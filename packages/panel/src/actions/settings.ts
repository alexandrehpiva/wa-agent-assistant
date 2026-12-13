/**
 * Settings use cases (spec section 10): the owner reads and adjusts the assistant's limits and the panel's own
 * parameters. The assistant decides what loosens a limit and keeps the authenticator gate; this layer forwards the
 * owner's request, translates the assistant's refusals into the panel's error codes, and writes the history.
 *
 * The authenticator code passes through `confirmAssistantSettings` to the daemon and nowhere else: it is not stored,
 * not logged, not put in an error and not returned.
 */
import type {
  AccountUsageEntry,
  AssistantConfigConfirmOutput,
  AssistantConfigProposeInput,
  AssistantConfigProposeOutput,
  SettingChangeRecord,
  SettingChangeValue,
  SettingEntry,
  SettingState,
  SettingsResponse,
} from "@wa-agent/contracts";
import {
  checkSettingValue,
  SETTING_OFF,
  SETTINGS_REGISTRY,
  SettingOwner,
  settingEntry,
} from "@wa-agent/contracts";
import { DaemonRpcError, DaemonUnavailableError } from "../contracts/daemon-errors.js";
import type { AssistantConfigSnapshot, SettingRecordInput } from "../contracts/ports.js";
import type { PanelSettingsView } from "../contracts/settings.js";
import type { ActionContext } from "./context.js";
import { ActionError } from "./errors.js";

const SCOPE_ASSISTANT = "assistant";
const SCOPE_PANEL = "panel";

/** How the assistant says why it refused (`details.reason`), or, failing that, its error code in lower case. */
const REASON = {
  VersionConflict: "version_conflict",
  GateDenied: "gate_denied",
  ConfirmationExpired: "confirmation_expired",
  GatePaused: "gate_paused",
  RateLimited: "rate_limited",
} as const;

const DAEMON_NOT_FOUND = "NOT_FOUND";
const DAEMON_UNSUPPORTED = "UNSUPPORTED";
const DAEMON_INVALID_INPUT = "INVALID_INPUT";
const DAEMON_POLICY_DENIED = "POLICY_DENIED";

function reasonOf(error: DaemonRpcError): string {
  const reason = error.details.reason;
  return typeof reason === "string" ? reason : error.code.toLowerCase();
}

function wholeNumber(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
}

interface Expectation {
  expectedVersion: string | number;
  scope: typeof SCOPE_ASSISTANT | typeof SCOPE_PANEL;
}

function versionConflict(expectation: Expectation, currentVersion: string | number): ActionError {
  return new ActionError("version_conflict", "The settings changed since they were read", {
    targetKind: "settings",
    targetId: expectation.scope,
    expectedVersion: expectation.expectedVersion,
    currentVersion,
  });
}

/** Translates an answer of the assistant into the panel's error; anything unknown stays an internal error. */
function translate(context: ActionContext, error: unknown): never {
  if (error instanceof DaemonUnavailableError) {
    throw new ActionError("daemon_unavailable", context.catalog.daemonUnavailableReason);
  }
  if (!(error instanceof DaemonRpcError)) throw error;
  const reason = reasonOf(error);
  if (reason === REASON.GateDenied) {
    throw new ActionError("gate_denied", "The code was not accepted", {
      attemptsLeft: wholeNumber(error.details.attemptsLeft),
    });
  }
  if (reason === REASON.ConfirmationExpired) {
    throw new ActionError("confirmation_expired", "The held change expired or was cancelled");
  }
  if (reason === REASON.GatePaused || reason === REASON.RateLimited || error.code === "RATE_LIMITED") {
    throw new ActionError("rate_limited", "The authenticator gate is paused", {
      limit: wholeNumber(error.details.limit),
      windowSec: wholeNumber(error.details.windowSec),
      retryAfterSec: wholeNumber(error.details.retryAfterSec),
    });
  }
  if (error.code === DAEMON_UNSUPPORTED) {
    throw new ActionError("daemon_unavailable", context.catalog.daemonUnavailableReason);
  }
  if (error.code === DAEMON_INVALID_INPUT)
    throw new ActionError("invalid_input", "The assistant refused the change");
  if (error.code === DAEMON_POLICY_DENIED)
    throw new ActionError("forbidden", "The assistant refused the request");
  throw error;
}

async function viaDaemon<T>(
  context: ActionContext,
  call: () => Promise<T>,
  expectation?: Expectation,
): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (
      expectation !== undefined &&
      error instanceof DaemonRpcError &&
      reasonOf(error) === REASON.VersionConflict
    ) {
      throw await staleVersion(context, error, expectation);
    }
    return translate(context, error);
  }
}

/** The version conflict of the assistant, with the current version it reported or, failing that, read again. */
async function staleVersion(
  context: ActionContext,
  error: DaemonRpcError,
  expectation: Expectation,
): Promise<ActionError> {
  const reported = error.details.currentVersion;
  if (typeof reported === "string" || typeof reported === "number")
    return versionConflict(expectation, reported);
  const current = await context.daemon.assistantConfigGet().then(
    (config) => config.version,
    () => expectation.expectedVersion,
  );
  return versionConflict(expectation, current);
}

/** The state of one setting as the screen reads it; `value` is `null` when the setting is off. */
function stateOf(entry: SettingEntry, value: number | null): SettingState {
  return {
    value,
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

/** The values of the keys the registry knows for one owner, in registry order; anything else is left out. */
function registeredValues(
  owner: SettingOwner,
  from: (entry: SettingEntry) => SettingState | undefined,
): Record<string, SettingState> {
  const values: Record<string, SettingState> = {};
  for (const entry of SETTINGS_REGISTRY) {
    if (entry.owner !== owner) continue;
    const state = from(entry);
    if (state !== undefined) values[entry.key] = state;
  }
  return values;
}

async function readUsage(context: ActionContext): Promise<AccountUsageEntry[] | undefined> {
  try {
    const usage = await context.daemon.accountUsage();
    return usage.available ? usage.accounts : undefined;
  } catch {
    // The usage is a nicety: an assistant without the call, or without an account manager, just has none.
    return undefined;
  }
}

export async function getSettings(context: ActionContext): Promise<SettingsResponse> {
  const config = await viaDaemon(context, () => context.daemon.assistantConfigGet());
  const [panel, usage] = await Promise.all([context.repos.settings.read(), readUsage(context)]);
  return {
    assistant: {
      version: config.version,
      values: registeredValues(SettingOwner.Assistant, (entry) => config.values[entry.key]),
    },
    panel: {
      version: panel.version,
      values: registeredValues(SettingOwner.Panel, (entry) =>
        stateOf(
          entry,
          panel.values[entry.key] === undefined ? entry.default : (panel.values[entry.key] ?? null),
        ),
      ),
    },
    readOnly: config.readOnly,
    ...(usage === undefined ? {} : { usage: { accounts: usage } }),
  };
}

/**
 * The panel's own values the screen needs at once, read from the panel's database alone: it does not depend on the
 * assistant being up, so the notice of an undo lasts what the owner set even when Settings cannot open.
 */
export async function getPanelSettings(context: ActionContext): Promise<PanelSettingsView> {
  return { undoToastSeconds: await context.repos.settings.undoToastSeconds() };
}

/** Refuses a key that is not registered for the owner and a value outside what the registry allows. */
function validate(
  owner: SettingOwner,
  changes: Readonly<Record<string, SettingChangeValue | undefined>>,
): void {
  for (const [key, value] of Object.entries(changes)) {
    const entry = settingEntry(key);
    if (entry === undefined || entry.owner !== owner || value === undefined) {
      throw new ActionError("invalid_input", `${key}: not a setting you can change here`);
    }
    const verdict = checkSettingValue(entry, value);
    if (verdict !== "ok") throw new ActionError("invalid_input", `${key}: ${verdict}`);
  }
}

/** What a requested value becomes: a number, `null` for off, the default for `null`. */
function resolved(entry: SettingEntry, change: SettingChangeValue): number | null {
  if (change === SETTING_OFF) return null;
  return change === null ? entry.default : change;
}

/** One history row per key whose value moved between two readings of the assistant's configuration. */
function diffRows(
  before: AssistantConfigSnapshot,
  after: AssistantConfigSnapshot,
  keys: readonly string[],
  confirmedWithCode: boolean,
): SettingRecordInput[] {
  const rows: SettingRecordInput[] = [];
  for (const key of keys) {
    const from = before.values[key]?.value;
    const to = after.values[key]?.value;
    if (from === undefined || to === undefined || from === to) continue;
    rows.push({ scope: SCOPE_ASSISTANT, key, from, to, confirmedWithCode });
  }
  return rows;
}

export async function patchAssistantSettings(
  context: ActionContext,
  body: AssistantConfigProposeInput,
): Promise<AssistantConfigProposeOutput> {
  validate(SettingOwner.Assistant, body.changes);
  const before = await viaDaemon(context, () => context.daemon.assistantConfigGet());
  if (before.version !== body.expectedVersion) {
    throw versionConflict({ expectedVersion: body.expectedVersion, scope: SCOPE_ASSISTANT }, before.version);
  }
  const outcome = await viaDaemon(context, () => context.daemon.assistantConfigPropose(body), {
    expectedVersion: body.expectedVersion,
    scope: SCOPE_ASSISTANT,
  });
  if (outcome.applied.length > 0) {
    const after = await context.daemon.assistantConfigGet().catch(() => null);
    const rows =
      after === null
        ? appliedFromRequest(before, body, outcome.applied)
        : diffRows(before, after, outcome.applied, false);
    await context.repos.settings.record(rows);
  }
  return outcome;
}

/** When the assistant cannot be read again, the history takes the values the request asked for. */
function appliedFromRequest(
  before: AssistantConfigSnapshot,
  body: AssistantConfigProposeInput,
  applied: readonly string[],
): SettingRecordInput[] {
  const rows: SettingRecordInput[] = [];
  for (const key of applied) {
    const entry = settingEntry(key);
    const change = body.changes[key];
    const from = before.values[key]?.value;
    if (entry === undefined || change === undefined || from === undefined) continue;
    const to = resolved(entry, change);
    if (to !== from) rows.push({ scope: SCOPE_ASSISTANT, key, from, to, confirmedWithCode: false });
  }
  return rows;
}

export async function confirmAssistantSettings(
  context: ActionContext,
  body: { confirmationId: string; code: string },
): Promise<AssistantConfigConfirmOutput> {
  // Read first: when the assistant cannot be reached the code is not sent, so no attempt is spent.
  const before = await viaDaemon(context, () => context.daemon.assistantConfigGet());
  const outcome = await viaDaemon(context, () => context.daemon.assistantConfigConfirm(body), {
    expectedVersion: before.version,
    scope: SCOPE_ASSISTANT,
  });
  const after = await context.daemon.assistantConfigGet().catch(() => null);
  if (after !== null) await context.repos.settings.record(diffRows(before, after, outcome.applied, true));
  return { applied: outcome.applied };
}

export async function cancelAssistantSettings(
  context: ActionContext,
  body: { confirmationId: string },
): Promise<{ cancelled: boolean }> {
  try {
    return await context.daemon.assistantConfigCancel(body);
  } catch (error) {
    // An unknown confirmation is already gone: cancelling it again changes nothing.
    if (error instanceof DaemonRpcError && error.code === DAEMON_NOT_FOUND) return { cancelled: false };
    return translate(context, error);
  }
}

export async function patchPanelSettings(
  context: ActionContext,
  body: { expectedVersion: number; changes: Readonly<Record<string, SettingChangeValue | undefined>> },
): Promise<{ applied: string[]; version: number }> {
  validate(SettingOwner.Panel, body.changes);
  const settings = context.repos.settings;
  const snapshot = await settings.read();
  const expectation: Expectation = { expectedVersion: body.expectedVersion, scope: SCOPE_PANEL };
  if (snapshot.version !== body.expectedVersion) throw versionConflict(expectation, snapshot.version);

  const values = { ...snapshot.values };
  const rows: SettingRecordInput[] = [];
  for (const [key, change] of Object.entries(body.changes)) {
    const entry = settingEntry(key);
    if (entry === undefined || change === undefined) continue;
    const from = snapshot.values[key] ?? entry.default;
    const to = resolved(entry, change);
    if (to === from) continue;
    if (to === entry.default) delete values[key];
    else values[key] = to;
    rows.push({ scope: SCOPE_PANEL, key, from, to, confirmedWithCode: false });
  }
  if (rows.length === 0) return { applied: [], version: snapshot.version };

  const version = await settings.apply(snapshot.version, values, rows);
  if (version === null) throw versionConflict(expectation, (await settings.read()).version);
  return { applied: rows.map((row) => row.key), version };
}

export interface SettingsHistoryQuery {
  scope?: SettingChangeRecord["scope"] | undefined;
  limit?: number | undefined;
  before?: number | undefined;
}

export async function settingsHistory(
  context: ActionContext,
  query: SettingsHistoryQuery,
): Promise<{ changes: SettingChangeRecord[] }> {
  const changes = await context.repos.settings.history({
    ...(query.scope === undefined ? {} : { scope: query.scope }),
    limit: query.limit ?? HISTORY_PAGE,
    ...(query.before === undefined ? {} : { before: query.before }),
  });
  return { changes };
}

const HISTORY_PAGE = 50;
