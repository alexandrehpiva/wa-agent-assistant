/**
 * Settings: the assistant RPC routes the panel calls (`assistantConfig*`, `accountUsage`, `agentTurnStats`) and the
 * panel HTTP routes of the Settings area (`/api/settings*`, and the duty measurement beside them). The assistant
 * accepts the configuration routes only from the command-line actor; the assistant, sessions and MCP are refused and
 * no MCP tool exposes them. A confirmation expires after 10 minutes.
 */
import { z } from "zod";
import {
  ASSISTANT_SETTING_KEYS,
  PANEL_SETTING_KEYS,
  SETTING_OWNERS,
  settingChangeRecordSchema,
  settingChangeValueSchema,
  settingValuesSchema,
} from "./settings.js";

/** Minutes a held change waits for its code. */
export const CONFIRMATION_TTL_MINUTES = 10;

/** The assistant keys the screen may change (those of the registry that the assistant owns). */
export const assistantSettingKeySchema = z.enum(ASSISTANT_SETTING_KEYS);
export const panelSettingKeySchema = z.enum(PANEL_SETTING_KEYS);

const changesOf = <K extends z.ZodType<string>>(key: K) =>
  z
    .partialRecord(key, settingChangeValueSchema)
    .refine((changes) => Object.keys(changes).length > 0, { message: "give at least one change" });

/** Revision of the approved assistant configuration; opaque. A change made meanwhile is a `version_conflict`. */
export const assistantConfigVersionSchema = z.string().min(1).max(128);

/* ---------- assistant RPC ---------- */

/**
 * What the Settings screen shows but never edits: send policy, authenticator gate, shell access, accounts and backends
 * queue, permission mode, tool tiers, and whether the web channel is enabled.
 */
export const ReadOnlySettingId = {
  SendPolicy: "send_policy",
  Gate: "gate",
  ShellAccess: "shell_access",
  AccountsQueue: "accounts_queue",
  PermissionMode: "permission_mode",
  ToolTiers: "tool_tiers",
  WebChannel: "web_channel",
} as const;
export type ReadOnlySettingId = (typeof ReadOnlySettingId)[keyof typeof ReadOnlySettingId];
export const READ_ONLY_SETTING_IDS = Object.values(ReadOnlySettingId) as [
  ReadOnlySettingId,
  ...ReadOnlySettingId[],
];

const readOnlyScalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);

/** An item of the Read only section: its id, a main value and named details. Modes, counts and states, no free text. */
export const readOnlySettingSchema = z.object({
  id: z.enum(READ_ONLY_SETTING_IDS),
  value: readOnlyScalar,
  details: z.record(z.string(), readOnlyScalar).optional(),
});
export type ReadOnlySetting = z.infer<typeof readOnlySettingSchema>;

export const assistantConfigGetInputSchema = z.strictObject({});
export const assistantConfigGetOutputSchema = z.object({
  version: assistantConfigVersionSchema,
  values: settingValuesSchema,
  /** The items of the Read only section, read from the assistant's own configuration. Absent on an older assistant. */
  readOnly: z.array(readOnlySettingSchema).optional(),
});
export type AssistantConfigGetOutput = z.infer<typeof assistantConfigGetOutputSchema>;

/** `{ expectedVersion, changes: { "<key>": value, "off" or null (null = default) } }`. */
export const assistantConfigProposeInputSchema = z.strictObject({
  expectedVersion: assistantConfigVersionSchema,
  changes: changesOf(assistantSettingKeySchema),
});
export type AssistantConfigProposeInput = z.infer<typeof assistantConfigProposeInputSchema>;

/** One looser change held until a code is confirmed; `null` is off. */
export const looseningSchema = z.object({
  key: assistantSettingKeySchema,
  from: z.number().nullable(),
  to: z.number().nullable(),
});
export type Loosening = z.infer<typeof looseningSchema>;

export const pendingConfirmationSchema = z.object({
  confirmationId: z.string().min(1),
  loosening: z.array(looseningSchema).min(1),
  /** Epoch ms. */
  expiresAt: z.number().int(),
});
export type PendingConfirmation = z.infer<typeof pendingConfirmationSchema>;

/** `applied`: the keys written at once (tighter or neutral). `pending`: the looser ones, held for the code. */
export const assistantConfigProposeOutputSchema = z.object({
  applied: z.array(assistantSettingKeySchema),
  pending: pendingConfirmationSchema.nullable(),
});
export type AssistantConfigProposeOutput = z.infer<typeof assistantConfigProposeOutputSchema>;

/** The code is checked by the gate and never stored or logged. */
export const assistantConfigConfirmInputSchema = z.strictObject({
  confirmationId: z.string().min(1),
  code: z.string().min(1).max(64),
});
export const assistantConfigConfirmOutputSchema = z.object({
  applied: z.array(assistantSettingKeySchema),
});
export type AssistantConfigConfirmOutput = z.infer<typeof assistantConfigConfirmOutputSchema>;

export const assistantConfigCancelInputSchema = z.strictObject({ confirmationId: z.string().min(1) });
export const assistantConfigCancelOutputSchema = z.object({ cancelled: z.boolean() });

/** Plan usage of one account: the 5-hour and the weekly windows, as percentages (`null` when not measured). */
export const accountUsageEntrySchema = z.object({
  label: z.string(),
  fiveHourPercent: z.number().min(0).nullable(),
  weeklyPercent: z.number().min(0).nullable(),
  blocked: z.boolean(),
  measuredAt: z.number().int().nullable(),
});
export type AccountUsageEntry = z.infer<typeof accountUsageEntrySchema>;

export const accountUsageInputSchema = z.strictObject({});
/** `available` is false when the account manager is absent; the panel then leaves `usage` out of `GET /api/settings`. */
export const accountUsageOutputSchema = z.object({
  available: z.boolean(),
  accounts: z.array(accountUsageEntrySchema),
});
export type AccountUsageOutput = z.infer<typeof accountUsageOutputSchema>;

/** `agentTurnStats`: the turns of an interval, with no text. */
export const agentTurnStatsInputSchema = z.strictObject({
  since: z.number().int().min(0),
  until: z.number().int().min(0),
});
export const agentTurnStatSchema = z.object({
  turnId: z.string(),
  at: z.number().int(),
  channel: z.string(),
  /** Number of panel write or control tools called in the turn. */
  panelWriteCalls: z.number().int().min(0),
});
export const agentTurnStatsOutputSchema = z.object({ turns: z.array(agentTurnStatSchema) });
export type AgentTurnStatsOutput = z.infer<typeof agentTurnStatsOutputSchema>;

/** RPC names of the assistant that the panel calls for Settings and the duty measurement. */
export const SETTINGS_RPC = {
  configGet: "assistantConfigGet",
  configPropose: "assistantConfigPropose",
  configConfirm: "assistantConfigConfirm",
  configCancel: "assistantConfigCancel",
  accountUsage: "accountUsage",
  agentTurnStats: "agentTurnStats",
} as const;

/* ---------- panel HTTP ---------- */

/** `GET /api/settings`. `usage` is left out when the account manager is absent. */
export const settingsResponseSchema = z.object({
  assistant: assistantConfigGetOutputSchema,
  panel: z.object({ version: z.number().int().min(0), values: settingValuesSchema }),
  readOnly: z.array(readOnlySettingSchema),
  usage: z.object({ accounts: z.array(accountUsageEntrySchema) }).optional(),
});
export type SettingsResponse = z.infer<typeof settingsResponseSchema>;

/** `GET /api/settings/panel`: the panel's own values the screen applies at once; owner only, never reads the assistant. */
export const settingsPanelGetResponseSchema = z.object({ undoToastSeconds: z.number().int().min(1) });
export type SettingsPanelGetResponse = z.infer<typeof settingsPanelGetResponseSchema>;

/** `PATCH /api/settings/assistant`: the body of `assistantConfigPropose`; the answer is its output. */
export const settingsAssistantPatchBodySchema = assistantConfigProposeInputSchema;
export const settingsAssistantPatchResponseSchema = assistantConfigProposeOutputSchema;

/** `POST /api/settings/assistant/confirm`: 403 `gate_denied` with `details.attemptsLeft`, 410 `confirmation_expired`, 429 when the gate paused. */
export const settingsConfirmBodySchema = assistantConfigConfirmInputSchema;
export const settingsConfirmResponseSchema = assistantConfigConfirmOutputSchema;

export const settingsCancelBodySchema = assistantConfigCancelInputSchema;
export const settingsCancelResponseSchema = assistantConfigCancelOutputSchema;

/** `PATCH /api/settings/panel`: panel keys only; no code, recorded in the history. */
export const settingsPanelPatchBodySchema = z.strictObject({
  expectedVersion: z.number().int().min(0),
  changes: changesOf(panelSettingKeySchema),
});
export const settingsPanelPatchResponseSchema = z.object({
  applied: z.array(panelSettingKeySchema),
  version: z.number().int().min(0),
});
export type SettingsPanelPatchBody = z.infer<typeof settingsPanelPatchBodySchema>;

/** `GET /api/settings/history`. */
export const settingsHistoryQuerySchema = z.strictObject({
  scope: z.enum(SETTING_OWNERS).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  before: z.coerce.number().int().min(0).optional(),
});
export const settingsHistoryResponseSchema = z.object({ changes: z.array(settingChangeRecordSchema) });

/** Routes of the Settings area (all owner only, with an accepted Origin on writes). */
export const SETTINGS_ROUTES = {
  get: { method: "GET", path: "/api/settings" },
  assistantPatch: { method: "PATCH", path: "/api/settings/assistant" },
  assistantConfirm: { method: "POST", path: "/api/settings/assistant/confirm" },
  assistantCancel: { method: "POST", path: "/api/settings/assistant/cancel" },
  panelGet: { method: "GET", path: "/api/settings/panel" },
  panelPatch: { method: "PATCH", path: "/api/settings/panel" },
  history: { method: "GET", path: "/api/settings/history" },
  duty: { method: "GET", path: "/api/health/duty" },
} as const;
