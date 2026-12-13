/**
 * A stand-in for the assistant's configuration routes, for the panel's tests. It follows the contract: a version, the
 * values with their registry description, a proposal that applies what tightens and holds what loosens, a
 * confirmation with the authenticator code, an attempt limit and an expiry. The decision "what loosens" is the
 * assistant's (here read from the registry's direction rule); the panel never takes it.
 */
import {
  type AccountUsageOutput,
  type AssistantConfigProposeInput,
  type AssistantConfigProposeOutput,
  CONFIRMATION_TTL_MINUTES,
  type Loosening,
  type ReadOnlySetting,
  SETTING_OFF,
  SETTINGS_REGISTRY,
  SettingDirection,
  SettingOwner,
  type SettingState,
  settingEntry,
} from "@wa-agent/contracts";
import type { AssistantConfigSnapshot } from "../../src/contracts/ports.js";
import { DaemonRpcError } from "../../src/daemon/index.js";

/** The only authenticator code this stand-in accepts. */
export const VALID_CODE = "123456";
export const MAX_FAILED_ATTEMPTS = 3;
const GATE_PAUSE_SECONDS = 300;

interface Held {
  confirmationId: string;
  loosening: Loosening[];
  expiresAt: number;
}

export const SAMPLE_READ_ONLY: ReadOnlySetting[] = [
  { id: "send_policy", value: "recipients_only", details: { recipients: 2, groups: 1 } },
  { id: "gate", value: "authenticator" },
  { id: "shell_access", value: false },
  { id: "accounts_queue", value: 2, details: { backends: 1 } },
  { id: "permission_mode", value: "default" },
  { id: "tool_tiers", value: "standard" },
  { id: "web_channel", value: true },
];

export class FakeAssistantConfig {
  readOnly: ReadOnlySetting[] = SAMPLE_READ_ONLY;
  usage: AccountUsageOutput = { available: false, accounts: [] };
  /** When set, `accountUsage` rejects (an assistant that does not know the call). */
  usageFails = false;
  readonly proposals: AssistantConfigProposeInput[] = [];
  readonly receivedCodes: string[] = [];
  held: Held | null = null;
  private revision = 1;
  private failed = 0;
  private pausedUntil = 0;
  private confirmations = 0;
  private readonly values = new Map<string, number | null>();

  constructor(private readonly now: () => number) {
    for (const entry of SETTINGS_REGISTRY) {
      if (entry.owner === SettingOwner.Assistant) this.values.set(entry.key, entry.default);
    }
  }

  get version(): string {
    return `rev-${this.revision}`;
  }

  /** The value a key has right now (`null` is off). */
  valueOf(key: string): number | null | undefined {
    return this.values.get(key);
  }

  /** Changes a value as if the file had been edited by hand and reloaded. */
  edit(key: string, value: number | null): void {
    this.values.set(key, value);
    this.revision += 1;
  }

  snapshot(): AssistantConfigSnapshot {
    const values: Record<string, SettingState> = {};
    for (const entry of SETTINGS_REGISTRY) {
      if (entry.owner !== SettingOwner.Assistant) continue;
      values[entry.key] = {
        value: this.values.get(entry.key) ?? null,
        default: entry.default,
        min: entry.min,
        max: entry.max,
        offAllowed: entry.offAllowed,
        unit: entry.unit,
        applies: entry.applies,
        rule: entry.direction,
        section: entry.section,
      };
    }
    return { version: this.version, values, readOnly: this.readOnly };
  }

  private loosens(key: string, to: number | null): boolean {
    const entry = settingEntry(key);
    const from = this.values.get(key) ?? null;
    if (entry === undefined || entry.direction === SettingDirection.Neutral) return false;
    if (entry.direction === SettingDirection.OffOrRaiseAsksCode && to === null) return from !== null;
    if (to === null || from === null) return false;
    return to > from;
  }

  propose(input: AssistantConfigProposeInput): AssistantConfigProposeOutput {
    this.proposals.push(input);
    if (input.expectedVersion !== this.version) {
      throw new DaemonRpcError("INVALID_INPUT", "the configuration changed", {
        reason: "version_conflict",
        currentVersion: this.version,
      });
    }
    const applied: string[] = [];
    const loosening: Loosening[] = [];
    for (const [key, change] of Object.entries(input.changes)) {
      const entry = settingEntry(key);
      if (entry === undefined || change === undefined) continue;
      const to = change === SETTING_OFF ? null : change === null ? entry.default : change;
      const from = this.values.get(key) ?? null;
      if (to === from) continue;
      if (this.loosens(key, to)) loosening.push({ key: key as Loosening["key"], from, to });
      else {
        this.values.set(key, to);
        applied.push(key);
      }
    }
    if (applied.length > 0) this.revision += 1;
    this.held = null;
    if (loosening.length > 0) {
      this.confirmations += 1;
      this.failed = 0;
      this.held = {
        confirmationId: `confirm-${this.confirmations}`,
        loosening,
        expiresAt: this.now() + CONFIRMATION_TTL_MINUTES * 60_000,
      };
    }
    return {
      applied: applied as AssistantConfigProposeOutput["applied"],
      pending: this.held,
    };
  }

  confirm(input: { confirmationId: string; code: string }): { applied: string[] } {
    this.receivedCodes.push(input.code);
    const held = this.held;
    if (held === null || held.confirmationId !== input.confirmationId || this.now() > held.expiresAt) {
      this.held = null;
      throw new DaemonRpcError("NOT_FOUND", "no such confirmation", { reason: "confirmation_expired" });
    }
    if (this.now() < this.pausedUntil) {
      throw new DaemonRpcError("RATE_LIMITED", "the gate is paused", {
        reason: "gate_paused",
        limit: MAX_FAILED_ATTEMPTS,
        windowSec: GATE_PAUSE_SECONDS,
        retryAfterSec: Math.ceil((this.pausedUntil - this.now()) / 1000),
      });
    }
    if (input.code !== VALID_CODE) {
      this.failed += 1;
      if (this.failed >= MAX_FAILED_ATTEMPTS) this.pausedUntil = this.now() + GATE_PAUSE_SECONDS * 1000;
      throw new DaemonRpcError("POLICY_DENIED", "the code was not accepted", {
        reason: "gate_denied",
        attemptsLeft: Math.max(0, MAX_FAILED_ATTEMPTS - this.failed),
      });
    }
    for (const change of held.loosening) this.values.set(change.key, change.to);
    this.revision += 1;
    this.held = null;
    return { applied: held.loosening.map((change) => change.key) };
  }

  cancel(input: { confirmationId: string }): { cancelled: boolean } {
    if (this.held === null || this.held.confirmationId !== input.confirmationId) {
      throw new DaemonRpcError("NOT_FOUND", "no such confirmation", {});
    }
    this.held = null;
    return { cancelled: true };
  }

  accountUsage(): AccountUsageOutput {
    if (this.usageFails) throw new DaemonRpcError("INVALID_INPUT", "unknown method", {});
    return this.usage;
  }
}
