/**
 * The registry of the settings the owner can adjust from the panel: for each key its default, range, unit, when a
 * change applies, who owns the setting, and the DIRECTION RULE as data. The registry only describes: the decision
 * whether a given change loosens a limit stays in the assistant (`config-diff.ts`), and the assistant keeps the
 * authority over what is written. A test in the assistant compares each `direction` here with that table.
 *
 * Keys that already exist in the assistant configuration keep their names. This file holds those of the organization
 * and duty phase and those of the chat (the web channel files and the continuity of the conversation). Names for people
 * (labels, hints) live in the panel catalog, never here.
 *
 * `assistant.webChannel.enabled` is not here on purpose: the screen shows it read only (`ReadOnlySettingId.WebChannel`)
 * and turning it on is done from the terminal, with the authenticator code, so the propose route must refuse it.
 */
import { z } from "zod";
import { CHAT_LIMITS } from "../chat/constants.js";

export const SettingOwner = { Assistant: "assistant", Panel: "panel" } as const;
export type SettingOwner = (typeof SettingOwner)[keyof typeof SettingOwner];
export const SETTING_OWNERS = Object.values(SettingOwner) as [SettingOwner, ...SettingOwner[]];

/**
 * How a change of the number is judged by the code gate:
 * - `raising-asks-code`: raising it loosens the limit (asks for the code), lowering it is free; it cannot be turned off.
 * - `off-or-raise-asks-code`: turning it off or raising it loosens; turning it on or lowering it is free.
 * - `neutral`: no direction, never asks for the code (rotation windows, alerts that only warn, panel settings).
 */
export const SettingDirection = {
  RaisingAsksCode: "raising-asks-code",
  OffOrRaiseAsksCode: "off-or-raise-asks-code",
  Neutral: "neutral",
} as const;
export type SettingDirection = (typeof SettingDirection)[keyof typeof SettingDirection];
export const SETTING_DIRECTIONS = Object.values(SettingDirection) as [
  SettingDirection,
  ...SettingDirection[],
];

/** When a saved change takes effect. */
export const SettingApplies = {
  AtOnce: "at-once",
  NextReply: "next-reply",
  NextCard: "next-card",
  NextRotation: "next-rotation",
} as const;
export type SettingApplies = (typeof SettingApplies)[keyof typeof SettingApplies];
export const SETTING_APPLIES = Object.values(SettingApplies) as [SettingApplies, ...SettingApplies[]];

export const SettingUnit = {
  Count: "count",
  Turns: "turns",
  Steps: "steps",
  Seconds: "seconds",
  Hours: "hours",
  Usd: "usd",
  Percent: "percent",
  PerHour: "per-hour",
  PerMinute: "per-minute",
  Megabytes: "megabytes",
  /** Takes decimals (the file quota goes down to half a gigabyte). */
  Gigabytes: "gigabytes",
  Characters: "characters",
  Messages: "messages",
  /**
   * An on/off switch. In the registry and on the routes it is the number 0 (off) or 1 (on); in the configuration file it
   * is a boolean (`settingConfigValue` and `settingStoredValue` convert).
   */
  Flag: "flag",
} as const;
export type SettingUnit = (typeof SettingUnit)[keyof typeof SettingUnit];
export const SETTING_UNITS = Object.values(SettingUnit) as [SettingUnit, ...SettingUnit[]];

/** Units whose values may have decimals; every other setting takes whole numbers. */
const DECIMAL_UNITS: ReadonlySet<SettingUnit> = new Set([SettingUnit.Usd, SettingUnit.Gigabytes]);
export function isDecimalUnit(unit: SettingUnit): boolean {
  return DECIMAL_UNITS.has(unit);
}

/** Section of the Settings screen the key is shown in (the order is the order of the screen). */
export const SettingSection = {
  Limits: "limits",
  Conversation: "conversation",
  ChatAndFiles: "chat-and-files",
  Organization: "organization",
  Alerts: "alerts",
} as const;
export type SettingSection = (typeof SettingSection)[keyof typeof SettingSection];
export const SETTING_SECTIONS = Object.values(SettingSection) as [SettingSection, ...SettingSection[]];

export interface SettingEntry {
  /** Dotted path in the configuration, for example `assistant.limits.runsPerHour`. */
  readonly key: string;
  readonly owner: SettingOwner;
  readonly section: SettingSection;
  readonly unit: SettingUnit;
  /** Smallest and largest value the screen and the routes accept (inclusive). */
  readonly min: number;
  readonly max: number;
  /** The default the screen shows and the reset-to-default action restores. `null` means off. */
  readonly default: number | null;
  /** `true` when the setting can be turned off (the stored value is `null`). */
  readonly offAllowed: boolean;
  /**
   * What the schema of the assistant uses when the file lacks the key, when that differs from `default` (the daily
   * dollar limit: setup writes off, but a configuration without the key keeps 5 so no installation loosens on its own).
   */
  readonly schemaFallback?: number | null;
  readonly applies: SettingApplies;
  readonly direction: SettingDirection;
}

const assistant = SettingOwner.Assistant;
const panel = SettingOwner.Panel;

export const SETTINGS_REGISTRY: readonly SettingEntry[] = [
  {
    key: "assistant.limits.runsPerHour",
    owner: assistant,
    section: SettingSection.Limits,
    unit: SettingUnit.PerHour,
    min: 1,
    max: 10000,
    default: 20,
    offAllowed: false,
    applies: SettingApplies.AtOnce,
    direction: SettingDirection.RaisingAsksCode,
  },
  {
    key: "assistant.limits.dailyBudgetUsd",
    owner: assistant,
    section: SettingSection.Limits,
    unit: SettingUnit.Usd,
    min: 1,
    max: 500,
    default: null,
    offAllowed: true,
    schemaFallback: 5,
    applies: SettingApplies.AtOnce,
    direction: SettingDirection.OffOrRaiseAsksCode,
  },
  {
    key: "assistant.runner.maxBudgetUsdPerRun",
    owner: assistant,
    section: SettingSection.Limits,
    unit: SettingUnit.Usd,
    min: 0.5,
    max: 50,
    default: null,
    offAllowed: true,
    applies: SettingApplies.AtOnce,
    direction: SettingDirection.OffOrRaiseAsksCode,
  },
  {
    key: "assistant.limits.repliesPerMinute",
    owner: assistant,
    section: SettingSection.Limits,
    unit: SettingUnit.PerMinute,
    min: 1,
    max: 600,
    default: 12,
    offAllowed: false,
    applies: SettingApplies.AtOnce,
    direction: SettingDirection.RaisingAsksCode,
  },
  {
    key: "assistant.limits.circuitBreakerFailures",
    owner: assistant,
    section: SettingSection.Limits,
    unit: SettingUnit.Count,
    min: 1,
    max: 100,
    default: 3,
    offAllowed: false,
    applies: SettingApplies.AtOnce,
    direction: SettingDirection.RaisingAsksCode,
  },
  {
    key: "assistant.runner.maxTurns",
    owner: assistant,
    section: SettingSection.Limits,
    unit: SettingUnit.Steps,
    min: 10,
    max: 2000,
    default: 250,
    offAllowed: false,
    applies: SettingApplies.NextReply,
    direction: SettingDirection.RaisingAsksCode,
  },
  {
    key: "assistant.runner.wallClockSec",
    owner: assistant,
    section: SettingSection.Limits,
    unit: SettingUnit.Seconds,
    min: 60,
    max: 7200,
    default: 600,
    offAllowed: false,
    applies: SettingApplies.NextReply,
    direction: SettingDirection.RaisingAsksCode,
  },
  {
    key: "assistant.runner.idleSec",
    owner: assistant,
    section: SettingSection.Limits,
    unit: SettingUnit.Seconds,
    min: 30,
    max: 1800,
    default: 120,
    offAllowed: false,
    applies: SettingApplies.NextReply,
    direction: SettingDirection.RaisingAsksCode,
  },
  {
    // How many requests may wait while the assistant is answering another one; above this the owner hears "busy".
    key: "assistant.trigger.maxQueue",
    owner: assistant,
    section: SettingSection.Limits,
    unit: SettingUnit.Count,
    min: 1,
    max: 100,
    default: 5,
    offAllowed: false,
    applies: SettingApplies.AtOnce,
    direction: SettingDirection.RaisingAsksCode,
  },
  {
    // Age after which a request that was never answered is no longer served.
    key: "assistant.trigger.maxRequestAgeSec",
    owner: assistant,
    section: SettingSection.Limits,
    unit: SettingUnit.Seconds,
    min: 1,
    max: 86_400,
    default: 300,
    offAllowed: false,
    applies: SettingApplies.AtOnce,
    direction: SettingDirection.RaisingAsksCode,
  },
  {
    key: "assistant.approvals.ttlSec",
    owner: assistant,
    section: SettingSection.Limits,
    unit: SettingUnit.Seconds,
    min: 60,
    max: 7200,
    default: 3600,
    offAllowed: false,
    applies: SettingApplies.NextCard,
    direction: SettingDirection.RaisingAsksCode,
  },
  {
    key: "assistant.session.rotateAfterTurns",
    owner: assistant,
    section: SettingSection.Conversation,
    unit: SettingUnit.Turns,
    min: 5,
    max: 1000,
    default: 40,
    offAllowed: false,
    applies: SettingApplies.NextRotation,
    direction: SettingDirection.Neutral,
  },
  {
    key: "assistant.session.rotateAfterIdleHours",
    owner: assistant,
    section: SettingSection.Conversation,
    unit: SettingUnit.Hours,
    min: 1,
    max: 720,
    default: 12,
    offAllowed: false,
    applies: SettingApplies.NextRotation,
    direction: SettingDirection.Neutral,
  },
  {
    // Percent of the model's context window used at the end of a turn that makes the next turn start a new session.
    key: "assistant.session.rotateAtContextPercent",
    owner: assistant,
    section: SettingSection.Conversation,
    unit: SettingUnit.Percent,
    min: 40,
    max: 85,
    default: 60,
    offAllowed: false,
    applies: SettingApplies.NextReply,
    direction: SettingDirection.Neutral,
  },
  {
    key: "assistant.continuity.recentMessages",
    owner: assistant,
    section: SettingSection.Conversation,
    unit: SettingUnit.Messages,
    min: 5,
    max: 50,
    default: 20,
    offAllowed: false,
    applies: SettingApplies.NextRotation,
    direction: SettingDirection.Neutral,
  },
  {
    key: "assistant.continuity.maxSummaryChars",
    owner: assistant,
    section: SettingSection.Conversation,
    unit: SettingUnit.Characters,
    min: 1000,
    max: CHAT_LIMITS.summaryMax,
    default: 3000,
    offAllowed: false,
    applies: SettingApplies.NextRotation,
    direction: SettingDirection.Neutral,
  },
  {
    // Whether the WhatsApp conversation also gets the continuity summary at rotation.
    key: "assistant.continuity.inWhatsapp",
    owner: assistant,
    section: SettingSection.Conversation,
    unit: SettingUnit.Flag,
    min: 0,
    max: 1,
    default: 1,
    offAllowed: false,
    applies: SettingApplies.NextRotation,
    direction: SettingDirection.Neutral,
  },
  {
    // The independent content judge: a switch, off by default. Turning it ON loosens (a marked turn can be released), so
    // it asks for the authenticator code like raising a limit; turning it off is free.
    key: "assistant.taintJudge.enabled",
    owner: assistant,
    section: SettingSection.Limits,
    unit: SettingUnit.Flag,
    min: 0,
    max: 1,
    default: 0,
    offAllowed: false,
    applies: SettingApplies.AtOnce,
    direction: SettingDirection.RaisingAsksCode,
  },
  {
    // Seconds the judge has to answer; a late answer keeps the mark, so the value never releases anything.
    key: "assistant.taintJudge.timeoutSec",
    owner: assistant,
    section: SettingSection.Limits,
    unit: SettingUnit.Seconds,
    min: 1,
    max: 120,
    default: 25,
    offAllowed: false,
    applies: SettingApplies.AtOnce,
    direction: SettingDirection.Neutral,
  },
  {
    key: "assistant.taintJudge.maxConcurrent",
    owner: assistant,
    section: SettingSection.Limits,
    unit: SettingUnit.Count,
    min: 1,
    max: 8,
    default: 2,
    offAllowed: false,
    applies: SettingApplies.AtOnce,
    direction: SettingDirection.Neutral,
  },
  {
    key: "assistant.taintJudge.maxItemsPerTurn",
    owner: assistant,
    section: SettingSection.Limits,
    unit: SettingUnit.Count,
    min: 1,
    max: 50,
    default: 12,
    offAllowed: false,
    applies: SettingApplies.AtOnce,
    direction: SettingDirection.Neutral,
  },
  {
    // Longer texts are not judged and keep the mark (400 000 tokens at 4 characters per token by default).
    key: "assistant.taintJudge.maxChars",
    owner: assistant,
    section: SettingSection.Limits,
    unit: SettingUnit.Characters,
    min: 500,
    max: 4_000_000,
    default: 1_600_000,
    offAllowed: false,
    applies: SettingApplies.AtOnce,
    direction: SettingDirection.Neutral,
  },
  {
    // Minutes a verdict is remembered (the registry has no minutes unit; the panel text says minutes).
    key: "assistant.taintJudge.cacheMinutes",
    owner: assistant,
    section: SettingSection.Limits,
    unit: SettingUnit.Count,
    min: 1,
    max: 10_080,
    default: 720,
    offAllowed: false,
    applies: SettingApplies.AtOnce,
    direction: SettingDirection.Neutral,
  },
  {
    key: "assistant.taintJudge.cacheEntries",
    owner: assistant,
    section: SettingSection.Limits,
    unit: SettingUnit.Count,
    min: 1,
    max: 5000,
    default: 500,
    offAllowed: false,
    applies: SettingApplies.AtOnce,
    direction: SettingDirection.Neutral,
  },
  {
    // Seconds without an answer in the chat before the same approval card also goes to WhatsApp; off = never.
    key: "assistant.webChannel.approvalFallbackSec",
    owner: assistant,
    section: SettingSection.ChatAndFiles,
    unit: SettingUnit.Seconds,
    min: 15,
    max: 600,
    default: 60,
    offAllowed: true,
    applies: SettingApplies.AtOnce,
    direction: SettingDirection.Neutral,
  },
  {
    key: "assistant.webChannel.maxImageMb",
    owner: assistant,
    section: SettingSection.ChatAndFiles,
    unit: SettingUnit.Megabytes,
    min: 1,
    max: 25,
    default: 10,
    offAllowed: false,
    applies: SettingApplies.AtOnce,
    direction: SettingDirection.RaisingAsksCode,
  },
  {
    key: "assistant.webChannel.maxDocumentMb",
    owner: assistant,
    section: SettingSection.ChatAndFiles,
    unit: SettingUnit.Megabytes,
    min: 1,
    max: 64,
    default: 25,
    offAllowed: false,
    applies: SettingApplies.AtOnce,
    direction: SettingDirection.RaisingAsksCode,
  },
  {
    key: "assistant.webChannel.fileQuotaGb",
    owner: assistant,
    section: SettingSection.ChatAndFiles,
    unit: SettingUnit.Gigabytes,
    min: 0.5,
    max: 50,
    default: 5,
    offAllowed: false,
    applies: SettingApplies.AtOnce,
    direction: SettingDirection.Neutral,
  },
  {
    key: "assistant.webChannel.fileWarnPercent",
    owner: assistant,
    section: SettingSection.ChatAndFiles,
    unit: SettingUnit.Percent,
    min: 50,
    max: 100,
    default: 80,
    offAllowed: false,
    applies: SettingApplies.AtOnce,
    direction: SettingDirection.Neutral,
  },
  {
    key: "assistant.alerts.planUsagePercent",
    owner: assistant,
    section: SettingSection.Alerts,
    unit: SettingUnit.Percent,
    min: 50,
    max: 100,
    default: 80,
    offAllowed: true,
    applies: SettingApplies.AtOnce,
    direction: SettingDirection.Neutral,
  },
  {
    key: "assistant.alerts.dailyTurns",
    owner: assistant,
    section: SettingSection.Alerts,
    unit: SettingUnit.Turns,
    min: 20,
    max: 20000,
    default: 150,
    offAllowed: true,
    applies: SettingApplies.AtOnce,
    direction: SettingDirection.Neutral,
  },
  {
    // Steps per hour of the assistant and sessions together (S-09). 0 means proposals only.
    key: "panel.organizeStepsPerHour",
    owner: panel,
    section: SettingSection.Organization,
    unit: SettingUnit.PerHour,
    min: 0,
    max: 300,
    default: 60,
    offAllowed: false,
    applies: SettingApplies.AtOnce,
    direction: SettingDirection.Neutral,
  },
  {
    key: "panel.undoToastSeconds",
    owner: panel,
    section: SettingSection.Organization,
    unit: SettingUnit.Seconds,
    min: 5,
    max: 30,
    default: 10,
    offAllowed: false,
    applies: SettingApplies.AtOnce,
    direction: SettingDirection.Neutral,
  },
];

export const SETTING_KEYS = SETTINGS_REGISTRY.map((entry) => entry.key);
export const ASSISTANT_SETTING_KEYS = SETTINGS_REGISTRY.filter((e) => e.owner === SettingOwner.Assistant).map(
  (e) => e.key,
) as [string, ...string[]];
export const PANEL_SETTING_KEYS = SETTINGS_REGISTRY.filter((e) => e.owner === SettingOwner.Panel).map(
  (e) => e.key,
) as [string, ...string[]];

/** The registry entry of a key, or `undefined` when it is not registered. */
export function settingEntry(key: string): SettingEntry | undefined {
  return SETTINGS_REGISTRY.find((entry) => entry.key === key);
}

/** Value a change gives to turn a setting off (`null` in a change means "back to the default"). */
export const SETTING_OFF = "off";

/**
 * A value in a change request: a number inside the range, `"off"` to turn the setting off (only where it can be), or
 * `null` to go back to the default. The distinction matters where the default is a number and off is allowed.
 */
export const settingChangeValueSchema = z.union([z.number(), z.literal(SETTING_OFF), z.null()]);
export type SettingChangeValue = z.infer<typeof settingChangeValueSchema>;

/**
 * Whether `value` is acceptable for the setting: an integer or number inside `[min, max]` (the daily and per-run
 * dollar limits take decimals), `"off"` only where it can be, `null` always (default). Returns the reason when not.
 */
export function checkSettingValue(
  entry: SettingEntry,
  value: SettingChangeValue,
): "ok" | "out-of-range" | "off-not-allowed" {
  if (value === null) return "ok";
  if (value === SETTING_OFF) return entry.offAllowed ? "ok" : "off-not-allowed";
  if (!Number.isFinite(value) || (!isDecimalUnit(entry.unit) && !Number.isInteger(value)))
    return "out-of-range";
  return value >= entry.min && value <= entry.max ? "ok" : "out-of-range";
}

/**
 * What the configuration file holds for a stored value: the number itself, except for a switch (`Flag`), which the file
 * keeps as a boolean. `null` stays `null`.
 */
export function settingConfigValue(entry: SettingEntry, stored: number | null): number | boolean | null {
  return entry.unit === SettingUnit.Flag && stored !== null ? stored === 1 : stored;
}

/** The stored value of what the configuration file holds: a boolean of a switch becomes 1 or 0. */
export function settingStoredValue(entry: SettingEntry, configValue: unknown): number | null {
  if (entry.unit === SettingUnit.Flag && typeof configValue === "boolean") return configValue ? 1 : 0;
  return typeof configValue === "number" ? configValue : null;
}

/** What a stored value is: a number, or `null` for off. */
export const settingStoredValueSchema = z.number().nullable();

/** The state of one setting as the Settings screen reads it: the current value and everything that describes it. */
export const settingStateSchema = z.object({
  /** `null` is off. */
  value: z.number().nullable(),
  default: z.number().nullable(),
  min: z.number(),
  max: z.number(),
  offAllowed: z.boolean(),
  unit: z.enum(SETTING_UNITS),
  applies: z.enum(SETTING_APPLIES),
  /** The direction rule: raising it may ask for the authenticator code. */
  rule: z.enum(SETTING_DIRECTIONS),
  section: z.enum(SETTING_SECTIONS),
});
export type SettingState = z.infer<typeof settingStateSchema>;

/** `{ version, values }` of one owner of settings. */
export const settingValuesSchema = z.record(z.string(), settingStateSchema);

/** History row (collection `settings_changes`): who is always the owner, so it is not stored; `confirmedWithCode` says whether a code approved it. */
export const settingChangeRecordSchema = z.object({
  id: z.string(),
  at: z.number().int(),
  scope: z.enum(SETTING_OWNERS),
  key: z.string(),
  /** `null` is off (or the default of a key whose default is off). */
  from: z.number().nullable(),
  to: z.number().nullable(),
  confirmedWithCode: z.boolean(),
});
export type SettingChangeRecord = z.infer<typeof settingChangeRecordSchema>;
