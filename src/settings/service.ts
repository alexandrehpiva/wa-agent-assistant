/**
 * The assistant side of the Settings area: read the adjustable limits, propose changes, confirm the ones that loosen
 * a limit with the authenticator code, cancel, and read the plan usage.
 *
 * Who decides what loosens is NOT here. The direction of each change comes from the human gate's own table
 * (`config-diff`, through `looserKeys`) and the code is checked by the gate's authenticator (through `checkCode`), with
 * its attempt limits, locks and replay protection. This service only validates the request (registry range and the
 * strict schema of the configuration), applies what tightens or is neutral at once, holds what loosens until a valid
 * code arrives (10 minutes), and refuses anything stale. The code is handed to `checkCode` and forgotten: it is never
 * stored, returned or logged here.
 *
 * Dependencies are ports, so this module needs only `core` and `policy`; the daemon composes the real ones.
 */
import {
  type AccountUsageOutput,
  type AssistantConfigConfirmOutput,
  type AssistantConfigGetOutput,
  type AssistantConfigProposeInput,
  type AssistantConfigProposeOutput,
  CONFIRMATION_TTL_MINUTES,
  checkSettingValue,
  type PendingConfirmation,
  type ReadOnlySetting,
  settingEntry,
} from "@wa-agent/contracts";
import type { PolicyConfig } from "../core/types.js";
import { WaError } from "../core/types.js";
import type { AssistantConfig } from "../policy/index.js";
import { readOnlyItems } from "./read-only.js";
import {
  assistantEntries,
  readStored,
  resolveChange,
  type StoredValue,
  stateOf,
  versionOf,
  withValues,
} from "./values.js";

/** The reasons carried in `details.reason` of the errors of these routes (the panel maps them to its own codes). */
export const SettingsReason = {
  VersionConflict: "version_conflict",
  ConfirmationExpired: "confirmation_expired",
  ConfirmationUnknown: "confirmation_unknown",
  GateDenied: "gate_denied",
  GateLocked: "gate_locked",
  GateUnavailable: "gate_unavailable",
  InvalidValue: "invalid_value",
} as const;
export type SettingsReason = (typeof SettingsReason)[keyof typeof SettingsReason];

/** The approved configuration, as the daemon holds it. */
export interface EffectiveSnapshot {
  policy: PolicyConfig;
  assistant: AssistantConfig;
}

/** One key changing: values are stored values (`null` is off). */
export interface SettingChange {
  key: string;
  from: StoredValue;
  to: StoredValue;
}

/** What the gate's authenticator says about a typed code. */
export type CodeVerdict =
  | "approved"
  | "wrong"
  | "malformed"
  | "replayed"
  | "locked"
  | "not_enrolled"
  | "unavailable";

export interface CommitRequest {
  /** The approved configuration the change was computed from: the daemon refuses to commit if it is no longer the one in force. */
  base: EffectiveSnapshot;
  next: AssistantConfig;
  changes: readonly SettingChange[];
  /** An authenticator code approved this change (a loosening). */
  confirmedWithCode: boolean;
}

export interface SettingsDeps {
  now(): number;
  newId(): string;
  approved(): EffectiveSnapshot;
  /** Registered keys whose change from `before` to `after` the human gate treats as looser. */
  looserKeys(before: AssistantConfig, after: AssistantConfig): ReadonlySet<string>;
  /** Writes the keys to the configuration file, adopts the result as approved, applies it live and audits it. */
  commit(request: CommitRequest): Promise<void>;
  /** Asks the human gate whether the code approves the loosening from `base` to `next`. */
  checkCode(code: string, base: EffectiveSnapshot, next: AssistantConfig): Promise<CodeVerdict>;
  /** Attempts left before the gate locks, and until when it is locked (`null` when unknown). */
  gateStatus(): Promise<{ attemptsLeft: number; lockedUntil: number | null } | null>;
  accountUsage(): Promise<AccountUsageOutput>;
}

interface Held {
  expiresAt: number;
  /** Only the keys that loosen: where they were when proposed and where they should go. */
  changes: readonly SettingChange[];
}

function fail(
  code: ConstructorParameters<typeof WaError>[0],
  message: string,
  reason: SettingsReason,
  extra: Record<string, unknown> = {},
): WaError {
  return new WaError(code, message, { reason, ...extra });
}

export class SettingsService {
  private readonly held = new Map<string, Held>();
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: SettingsDeps) {}

  /** One operation at a time: a proposal and a confirmation never interleave. */
  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.chain.then(task, task);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private dropExpired(): void {
    const now = this.deps.now();
    for (const [id, entry] of this.held) if (entry.expiresAt <= now) this.held.delete(id);
  }

  async get(): Promise<AssistantConfigGetOutput & { readOnly: ReadOnlySetting[] }> {
    const { policy, assistant } = this.deps.approved();
    return {
      version: versionOf(assistant),
      values: stateOf(assistant),
      readOnly: readOnlyItems(policy, assistant),
    };
  }

  propose(input: AssistantConfigProposeInput): Promise<AssistantConfigProposeOutput> {
    return this.exclusive(async () => {
      this.dropExpired();
      const base = this.deps.approved();
      if (input.expectedVersion !== versionOf(base.assistant)) {
        throw fail(
          "POLICY_DENIED",
          "The configuration changed since it was read; read it again and repeat the change.",
          SettingsReason.VersionConflict,
          { currentVersion: versionOf(base.assistant) },
        );
      }
      const requested = this.resolveRequest(input.changes);
      const changes: SettingChange[] = [];
      for (const [key, to] of Object.entries(requested)) {
        const entry = settingEntry(key);
        if (entry === undefined) continue;
        const from = readStored(base.assistant, entry);
        if (from !== to) changes.push({ key, from, to });
      }
      if (changes.length === 0) return { applied: [], pending: null };

      // Validates the whole request with the strict schema before anything is written.
      const everything = withValues(base.assistant, valuesOf(changes));
      const looser = this.deps.looserKeys(base.assistant, everything);
      const tight = changes.filter((change) => !looser.has(change.key));
      const loose = changes.filter((change) => looser.has(change.key));

      const applied: string[] = [];
      if (tight.length > 0) {
        const next = withValues(base.assistant, valuesOf(tight));
        // Defense in depth: what is written without a code must not loosen anything, by the gate's own table.
        if (this.deps.looserKeys(base.assistant, next).size > 0) {
          throw new WaError("INTERNAL", "A change classified as not looser was refused on a second check.");
        }
        await this.deps.commit({ base, next, changes: tight, confirmedWithCode: false });
        applied.push(...tight.map((change) => change.key));
      }

      let pending: PendingConfirmation | null = null;
      if (loose.length > 0) {
        // The proposal replaces a confirmation that was still waiting: the screen shows one card at a time.
        this.held.clear();
        const confirmationId = this.deps.newId();
        const expiresAt = this.deps.now() + CONFIRMATION_TTL_MINUTES * 60_000;
        const heldChanges = loose;
        this.held.set(confirmationId, { expiresAt, changes: heldChanges });
        pending = {
          confirmationId,
          loosening: heldChanges.map((change) => ({
            key: change.key as PendingConfirmation["loosening"][number]["key"],
            from: change.from,
            to: change.to,
          })),
          expiresAt,
        };
      }
      return { applied: applied as AssistantConfigProposeOutput["applied"], pending };
    });
  }

  confirm(input: { confirmationId: string; code: string }): Promise<AssistantConfigConfirmOutput> {
    return this.exclusive(async () => {
      const entry = this.held.get(input.confirmationId);
      if (entry === undefined) {
        throw fail(
          "NOT_FOUND",
          "There is no change waiting for that confirmation.",
          SettingsReason.ConfirmationUnknown,
        );
      }
      if (entry.expiresAt <= this.deps.now()) {
        this.held.delete(input.confirmationId);
        throw fail(
          "NOT_FOUND",
          "The confirmation expired; nothing was changed.",
          SettingsReason.ConfirmationExpired,
        );
      }
      const base = this.deps.approved();
      // Each held key must still be where the owner saw it, and still loosen: otherwise the code would approve
      // something other than what was shown.
      const stale = entry.changes.some((change) => {
        const key = settingEntry(change.key);
        return key === undefined || readStored(base.assistant, key) !== change.from;
      });
      const next = stale ? null : withValues(base.assistant, valuesOf(entry.changes));
      const stillLoosens =
        next !== null &&
        entry.changes.every((change) => this.deps.looserKeys(base.assistant, next).has(change.key));
      if (next === null || !stillLoosens) {
        this.held.delete(input.confirmationId);
        throw fail(
          "POLICY_DENIED",
          "The configuration changed while the confirmation was waiting; nothing was changed.",
          SettingsReason.VersionConflict,
          { currentVersion: versionOf(base.assistant) },
        );
      }
      const verdict = await this.deps.checkCode(input.code, base, next);
      if (verdict !== "approved") throw await this.refusal(verdict);
      await this.deps.commit({ base, next, changes: entry.changes, confirmedWithCode: true });
      this.held.delete(input.confirmationId);
      return {
        applied: entry.changes.map((change) => change.key) as AssistantConfigConfirmOutput["applied"],
      };
    });
  }

  cancel(input: { confirmationId: string }): Promise<{ cancelled: boolean }> {
    return this.exclusive(async () => ({ cancelled: this.held.delete(input.confirmationId) }));
  }

  accountUsage(): Promise<AccountUsageOutput> {
    return this.deps.accountUsage();
  }

  private resolveRequest(changes: AssistantConfigProposeInput["changes"]): Record<string, StoredValue> {
    const resolved: Record<string, StoredValue> = {};
    const known = new Set(assistantEntries().map((entry) => entry.key));
    for (const [key, raw] of Object.entries(changes)) {
      const entry = settingEntry(key);
      if (entry === undefined || !known.has(key) || raw === undefined) {
        throw fail(
          "INVALID_INPUT",
          `"${key}" is not a setting that can be changed here.`,
          SettingsReason.InvalidValue,
          { key },
        );
      }
      const verdict = checkSettingValue(entry, raw);
      if (verdict !== "ok") {
        throw fail(
          "INVALID_INPUT",
          verdict === "off-not-allowed"
            ? `"${key}" cannot be turned off.`
            : `The value for "${key}" is outside ${entry.min} to ${entry.max}.`,
          SettingsReason.InvalidValue,
          { key, problem: verdict, min: entry.min, max: entry.max },
        );
      }
      resolved[key] = resolveChange(entry, raw);
    }
    return resolved;
  }

  private async refusal(verdict: Exclude<CodeVerdict, "approved">): Promise<WaError> {
    const status = await this.deps.gateStatus().catch(() => null);
    const now = this.deps.now();
    // The wrong code that uses the last attempt locks the gate in the same step: that answer already says so.
    const lockedNow =
      status?.lockedUntil !== null && status?.lockedUntil !== undefined && status.lockedUntil > now;
    if (verdict === "locked" || lockedNow) {
      const retryAfterSec =
        status?.lockedUntil === null || status?.lockedUntil === undefined
          ? 0
          : Math.max(1, Math.ceil((status.lockedUntil - now) / 1000));
      return fail(
        "RATE_LIMITED",
        "Too many wrong codes; the code gate is paused.",
        SettingsReason.GateLocked,
        {
          attemptsLeft: 0,
          retryAfterSec,
        },
      );
    }
    if (verdict === "not_enrolled" || verdict === "unavailable") {
      return fail(
        "POLICY_DENIED",
        "The authenticator code could not be checked; nothing was changed.",
        SettingsReason.GateUnavailable,
        { verdict },
      );
    }
    return fail(
      "POLICY_DENIED",
      "That code was not accepted; nothing was changed.",
      SettingsReason.GateDenied,
      {
        verdict,
        attemptsLeft: status?.attemptsLeft ?? 0,
      },
    );
  }
}

function valuesOf(changes: readonly SettingChange[]): Record<string, StoredValue> {
  return Object.fromEntries(changes.map((change) => [change.key, change.to]));
}
