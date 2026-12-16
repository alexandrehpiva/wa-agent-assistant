/**
 * Composition of the Settings area in the daemon: gives `SettingsService` its ports from what the daemon already
 * holds (the approved configuration and its write queue, the human gate with its authenticator, the account manager's
 * advice and the audit trail). Nothing here decides whether a change loosens a limit or whether a code is right: the
 * direction comes from `diffConfigs` and the code from the gate's own authenticator, with its attempt limits.
 */
import { randomUUID } from "node:crypto";
import {
  ASSISTANT_SETTING_KEYS,
  checkSettingValue,
  type SettingChangeValue,
  settingEntry,
} from "@wa-agent/contracts";
import type { AccountAdvisor } from "../agent/backends/account-advisor.js";
import {
  type ConfigHumanGate,
  type DiffOptions,
  diffConfigs,
  type EffectiveConfig,
  GATE_CODE_WRONG,
  runWithGateCode,
} from "../agent/human-gate/index.js";
import { WaError } from "../core/types.js";
import type { AssistantConfig } from "../policy/index.js";
import {
  type CodeVerdict,
  type SettingChange,
  type SettingsDeps,
  SettingsReason,
} from "../settings/service.js";
import { assistantEntries, readStored, resolveChange, withValues } from "../settings/values.js";
import { saveAssistantSettings } from "./config.js";
import type { DaemonPaths } from "./paths.js";

export interface SettingsPartsOptions {
  paths: DaemonPaths;
  now(): number;
  gate: ConfigHumanGate;
  /** Attempts left on the code gate (the same `TotpGate` as the chat); absent = unknown. */
  gateStatus?: SettingsDeps["gateStatus"];
  diffOptions?: DiffOptions;
  /** The approved configuration in force (the object changes identity on every adoption). */
  approved(): EffectiveConfig;
  /** Runs a task in the daemon's configuration queue (never two writes at once). */
  serialized<T>(task: () => Promise<T>): Promise<T>;
  /** Makes `next` the approved configuration: updates it in memory and writes the snapshot. */
  adopt(next: EffectiveConfig): Promise<void>;
  /** The running assistant (or `null`): receives the new values without a restart. */
  runtime(): { applyLiveSettings?(values: Readonly<Record<string, number | null>>): void } | null;
  accountAdvisor?: AccountAdvisor | undefined;
  /** Appends a row to the audit trail (best effort). */
  audit(row: { action: string; detail: string }): void;
  newId?: () => string;
}

const VERDICTS: ReadonlySet<string> = new Set([
  "wrong",
  "malformed",
  "replayed",
  "locked",
  "not_enrolled",
  "unavailable",
]);

function verdictOf(error: unknown): CodeVerdict | null {
  if (!(error instanceof WaError) || error.code !== "POLICY_DENIED") return null;
  const verdict = error.details?.verdict;
  if (error.details?.reason === GATE_CODE_WRONG && typeof verdict === "string" && VERDICTS.has(verdict)) {
    return verdict as CodeVerdict;
  }
  // No channel to check a code (authenticator not set up or the gate is unavailable): nothing is released.
  return "unavailable";
}

/** The values of every registered key in a configuration, to hand to the running assistant. */
function liveValues(config: AssistantConfig): Record<string, number | null> {
  const values: Record<string, number | null> = {};
  for (const key of ASSISTANT_SETTING_KEYS) {
    const entry = settingEntry(key);
    if (entry !== undefined) values[key] = readStored(config, entry);
  }
  return values;
}

function describeChange(change: SettingChange, confirmedWithCode: boolean): string {
  return `key=${change.key} from=${change.from ?? "off"} to=${change.to ?? "off"} code=${confirmedWithCode}`;
}

export function createSettingsDeps(options: SettingsPartsOptions): SettingsDeps {
  return {
    now: options.now,
    newId: options.newId ?? (() => randomUUID()),
    approved: () => options.approved(),

    looserKeys(before, after) {
      const policy = options.approved().policy;
      const diff = diffConfigs(
        { policy, assistant: before },
        { policy, assistant: after },
        options.diffOptions,
      );
      return new Set(diff.looser.map((change) => change.path));
    },

    async checkCode(code, base, next) {
      // The code lives only in the async context of this call (like the one the terminal sends) and is never kept.
      return runWithGateCode(code, async (): Promise<CodeVerdict> => {
        try {
          const diff = await options.gate.requireForConfigChange(
            "assistant.settings.update",
            base,
            { policy: base.policy, assistant: next },
            "cli",
          );
          // A diff that loosens nothing asks for no code; the service never calls with such a change.
          return diff.requiresGate ? "approved" : "unavailable";
        } catch (error) {
          const verdict = verdictOf(error);
          if (verdict === null) throw error;
          return verdict;
        }
      });
    },

    gateStatus: options.gateStatus ?? (async () => null),

    commit: (request) =>
      options.serialized(async () => {
        if (options.approved() !== request.base) {
          throw new WaError(
            "POLICY_DENIED",
            "The configuration changed while this change was being applied; nothing was applied.",
            { reason: SettingsReason.VersionConflict },
          );
        }
        const values = Object.fromEntries(request.changes.map((change) => [change.key, change.to]));
        await saveAssistantSettings(options.paths, values);
        await options.adopt({ policy: request.base.policy, assistant: request.next });
        options.runtime()?.applyLiveSettings?.(liveValues(request.next));
        for (const change of request.changes) {
          options.audit({
            action: "settings_change",
            detail: describeChange(change, request.confirmedWithCode),
          });
        }
      }),

    async accountUsage() {
      const advisor = options.accountAdvisor;
      if (advisor === undefined) return { available: false, accounts: [] };
      await advisor.refresh();
      const advice = advisor.read();
      if (advice === null) return { available: false, accounts: [] };
      return {
        available: true,
        accounts: advice.accounts.map((account) => ({
          label: account.id,
          fiveHourPercent: account.fiveHourPercent ?? null,
          weeklyPercent: account.weeklyPercent ?? null,
          blocked: account.blocked,
          measuredAt: account.measuredAt,
        })),
      };
    },
  };
}

/** What `wa agent set` reports: the key, where it was, where it is now, and whether anything changed. */
export interface SettingUpdateResult {
  key: string;
  previous: number | null;
  value: number | null;
  changed: boolean;
}

/**
 * Changes ONE adjustable key from a command (`wa agent set`), with the same rules as the Settings screen: the registry
 * range, the strict schema of the assistant, the human gate's own table for what loosens (the authenticator code, asked
 * on WhatsApp when the command has no terminal) and the same commit (write, adopt, apply live, audit). A change that
 * tightens or is neutral needs no code.
 */
export function createSettingUpdater(
  options: SettingsPartsOptions,
): (key: string, raw: SettingChangeValue) => Promise<SettingUpdateResult> {
  const deps = createSettingsDeps(options);
  return async (key, raw) => {
    const entry = assistantEntries().find((candidate) => candidate.key === key);
    if (entry === undefined) {
      throw new WaError("INVALID_INPUT", `"${key}" is not a setting that can be changed here.`, {
        reason: SettingsReason.InvalidValue,
        key,
      });
    }
    const verdict = checkSettingValue(entry, raw);
    if (verdict !== "ok") {
      throw new WaError(
        "INVALID_INPUT",
        verdict === "off-not-allowed"
          ? `"${key}" cannot be turned off.`
          : `The value for "${key}" is outside ${entry.min} to ${entry.max}.`,
        { reason: SettingsReason.InvalidValue, key, problem: verdict, min: entry.min, max: entry.max },
      );
    }
    const base = options.approved();
    const previous = readStored(base.assistant, entry);
    const value = resolveChange(entry, raw);
    if (previous === value) return { key, previous, value, changed: false };
    const next = withValues(base.assistant, { [key]: value });
    const loosens = deps.looserKeys(base.assistant, next).has(key);
    // Waits for the owner's code when the change loosens (and a command without a terminal asks on WhatsApp).
    await options.gate.requireForConfigChange(
      "assistant.settings.update",
      base,
      { policy: base.policy, assistant: next },
      "cli",
    );
    await deps.commit({
      base,
      next,
      changes: [{ key, from: previous, to: value }],
      confirmedWithCode: loosens,
    });
    return { key, previous, value, changed: true };
  };
}
