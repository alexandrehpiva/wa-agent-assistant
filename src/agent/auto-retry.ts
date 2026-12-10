/**
 * Automatic retry of a request that failed midway (total deadline, idleness, process ended, `claude` error), instead of
 * making the user type a manual `/retry`.
 *
 * Rules that live here (the pipeline only decides WHEN):
 * - which failures deserve a retry (those a fresh process can fix; step limit, cost limit, login and installation
 *   problems do not);
 * - what the previous attempt already did: each tool call with the result seen in the stream (done, failed, unknown),
 *   and which ones have side effects (everything that is not pure read in the tier table);
 * - the daemon's note to the model on the retry, which names exactly what already ran so nothing is repeated;
 * - the notices to the user, which never ask them to type `/retry`.
 */

import type { ClaudeEvent, ClaudeRunResult } from "../core/agent-ports.js";
import { t } from "../i18n/index.js";
import { type AssistantConfig, isClaudeCliBackend } from "../policy/assistant-config-schema.js";
import { TIER_TABLE, WA_TOOL_PREFIX } from "./approvals/tiers.js";
import { neutralize } from "./prompt.js";
import { describeBackend } from "./providers/provider-description.js";

type Failure = NonNullable<ClaudeRunResult["failure"]>;

/**
 * Failures that deserve ONE retry in a fresh process and conversation: the model started and stopped midway because of
 * the process or the API. Left out: `startup_timeout` and `tools_unavailable` (already retried once elsewhere), step
 * and cost limits (repeating hits the same limit), login, plan limit, missing `claude` and failure to spawn the process
 * (these need a fix on the machine).
 */
const RETRYABLE: ReadonlySet<Failure> = new Set<Failure>([
  "timeout",
  "idle_timeout",
  "killed",
  "exit_nonzero",
  "parse_error",
  "api_error",
]);

/** Does the failure deserve the automatic retry? A failure without a type counts as a generic error (it does). */
export function isAutoRetryable(failure: ClaudeRunResult["failure"]): boolean {
  return failure === undefined || RETRYABLE.has(failure);
}

/** Tool call of a run, with the outcome seen in the stream. */
export interface ToolCallRecord {
  toolUseId: string;
  /** Name as `claude` shows it (`mcp__wa__wa_sessions_inbox_send`, `Read`...). */
  name: string;
  input: unknown;
  /** `done` = result without error; `error` = result with error (refusal included); `unknown` = no result (stopped midway). */
  outcome: "done" | "error" | "unknown";
}

/** Prefix of the permission server's tools: never model calls. */
const PERMISSION_TOOL_PREFIX = "mcp__wa-perm__";

/** Short name: without the MCP prefix (`mcp__wa__wa_x` -> `wa_x`). */
export function shortToolName(name: string): string {
  return name.replace(/^mcp__[a-z0-9-]+__/i, "");
}

/**
 * Does the tool have effects beyond reading? Pure reading is unconditional T0 in the tier table (or conditional T0,
 * like `Read`, which is a read either way). A tool missing from the table counts as having effects (the safe side).
 */
export function hasSideEffect(name: string): boolean {
  if (name.startsWith(PERMISSION_TOOL_PREFIX)) return false;
  const short = name.startsWith(WA_TOOL_PREFIX) ? name.slice(WA_TOOL_PREFIX.length) : shortToolName(name);
  const rule = TIER_TABLE[short];
  return rule?.tier !== "T0";
}

/** Updates a run's call record with a stream event. */
export function trackToolEvent(calls: ToolCallRecord[], event: ClaudeEvent): void {
  if (event.type === "tool_use") {
    if (event.name.startsWith(PERMISSION_TOOL_PREFIX)) return;
    calls.push({ toolUseId: event.toolUseId, name: event.name, input: event.input, outcome: "unknown" });
    return;
  }
  if (event.type === "tool_result") {
    const call = calls.find((c) => c.toolUseId === event.toolUseId);
    if (call) call.outcome = event.isError ? "error" : "done";
  }
}

/** Calls with side effects that happened or may have happened (done or without a result). */
export function effectfulCalls(calls: readonly ToolCallRecord[]): ToolCallRecord[] {
  return calls.filter((c) => hasSideEffect(c.name) && c.outcome !== "error");
}

const INPUT_MAX_CHARS = 300;

function inputSummary(input: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(input ?? {}) ?? "{}";
  } catch {
    text = t("agentRuntime.autoRetry.inputUnserializable");
  }
  const flat = neutralize(text).replace(/\s+/g, " ");
  return flat.length > INPUT_MAX_CHARS ? `${flat.slice(0, INPUT_MAX_CHARS - 1)}…` : flat;
}

/** Duration for the user: up to 2 min in seconds, above that in minutes. */
export function humanDuration(seconds: number): string {
  if (seconds < 120) return `${seconds} s`;
  return `${Math.round(seconds / 60)} min`;
}

function failureForModel(failure: ClaudeRunResult["failure"], limits: AssistantConfig["runner"]): string {
  switch (failure) {
    case "timeout":
      return t("agentRuntime.autoRetry.modelFailure.timeout", { seconds: limits.wallClockSec });
    case "idle_timeout":
      return t("agentRuntime.autoRetry.modelFailure.idle", { seconds: limits.idleSec });
    case "killed":
      return t("agentRuntime.autoRetry.modelFailure.killed");
    default:
      return t("agentRuntime.autoRetry.modelFailure.generic", {
        failure: failure ?? t("agentRuntime.autoRetry.unknownError"),
      });
  }
}

/**
 * Daemon note at the end of the retried turn. It says why the earlier attempt stopped, names each side-effect call that
 * ran (or may have run) with a summarized input, and tells the model to check before repeating what has no result.
 * Daemon text, never the user's.
 */
export function autoRetryNote(input: {
  failure: ClaudeRunResult["failure"];
  calls: readonly ToolCallRecord[];
  limits: AssistantConfig["runner"];
}): string {
  const lines = [
    t("agentRuntime.autoRetry.note.header", { reason: failureForModel(input.failure, input.limits) }),
  ];
  const done = input.calls.filter((c) => hasSideEffect(c.name) && c.outcome === "done");
  const unknown = input.calls.filter((c) => hasSideEffect(c.name) && c.outcome === "unknown");
  if (done.length === 0 && unknown.length === 0) {
    lines.push(t("agentRuntime.autoRetry.note.noSideEffects"));
  } else {
    if (done.length > 0) {
      lines.push(
        t("agentRuntime.autoRetry.note.doneCalls"),
        ...done.map((c) => `- ${shortToolName(c.name)} ${inputSummary(c.input)}`),
      );
    }
    if (unknown.length > 0) {
      lines.push(
        t("agentRuntime.autoRetry.note.unknownCalls"),
        ...unknown.map((c) => `- ${shortToolName(c.name)} ${inputSummary(c.input)}`),
        t("agentRuntime.autoRetry.note.checkBeforeRepeat"),
      );
    }
    lines.push(t("agentRuntime.autoRetry.note.readOnlyMayRepeat"));
  }
  if (input.failure === "timeout") {
    lines.push(t("agentRuntime.autoRetry.note.timeoutShortPath"));
  }
  lines.push(t("agentRuntime.autoRetry.note.callToolsOnly"));
  return lines.join("\n");
}

/** How the automatic retry ended, for the notice to the user. */
export type AutoRetryState =
  /** Does not apply (success, or a failure that does not deserve a retry). */
  | "none"
  /** The retry ran and also failed. */
  | "retried"
  /** Not retried: the assistant is paused. */
  | "paused"
  /** Not retried: an approval request from the user is still open (another attempt would open a second card). */
  | "approval_pending";

function reasonForUser(failure: ClaudeRunResult["failure"], limits: AssistantConfig["runner"]): string {
  switch (failure) {
    case "timeout":
      return t("agentRuntime.autoRetry.reason.timeout", { duration: humanDuration(limits.wallClockSec) });
    case "idle_timeout":
      return t("agentRuntime.autoRetry.reason.idle", { duration: humanDuration(limits.idleSec) });
    case "killed":
      return t("agentRuntime.autoRetry.reason.killed");
    case "startup_timeout":
      return t("agentRuntime.autoRetry.reason.startupTimeout");
    case "tools_unavailable":
      return t("agentRuntime.autoRetry.reason.toolsUnavailable");
    default:
      return t("agentRuntime.autoRetry.reason.generic", {
        failure: failure ?? t("agentRuntime.autoRetry.unknownFailure"),
      });
  }
}

/** "; before stopping it had already run: a, b" when a side-effect call happened in some attempt. */
function effectsClause(calls: readonly ToolCallRecord[]): string {
  const names = [...new Set(effectfulCalls(calls).map((c) => shortToolName(c.name)))];
  return names.length > 0 ? t("agentRuntime.autoRetry.effectsClause", { names: names.join(", ") }) : "";
}

/**
 * Without a login, the notice names the provider of the last entry tried when it is not a Claude account (9router asks
 * for its key, not `claude auth login`).
 */
function notLoggedInNotice(result: ClaudeRunResult, config: AssistantConfig): string {
  const spec = config.backends.find((entry) => entry.id === result.backendId);
  if (spec && !isClaudeCliBackend(spec)) {
    const { displayName, loginWords } = describeBackend(spec);
    const step = loginWords.charAt(0).toUpperCase() + loginWords.slice(1);
    return t("agentRuntime.autoRetry.notice.notLoggedInOther", { displayName, step });
  }
  return t("agentRuntime.autoRetry.notice.notLoggedInClaude");
}

/** Why a configured last-resort entry did not answer, in one sentence appended to the usage-limit notice. */
function lastResortNotice(skip: NonNullable<ClaudeRunResult["lastResortSkipped"]>): string {
  const name = skip.provider ? ` (${skip.provider.name})` : "";
  const why =
    skip.reason === "needs_login"
      ? t("agentRuntime.autoRetry.lastResort.notLoggedIn", {
          hint: skip.provider ? `: ${skip.provider.loginHint}` : "",
        })
      : t("agentRuntime.autoRetry.lastResort.noResponse");
  return t("agentRuntime.autoRetry.lastResort.couldNotAnswer", { backend: skip.backendId, name, why });
}

/**
 * Notice to the user when the request failed. One sentence saying what failed and that nothing more will be tried;
 * it never asks for `/retry`. The cases that need a fix on the Mac say what the fix is.
 */
export function failureNotice(input: {
  result: ClaudeRunResult;
  config: AssistantConfig;
  autoRetry: AutoRetryState;
  calls: readonly ToolCallRecord[];
  usageLimit: (resetsAt: number | null) => string;
}): string {
  const { result, config, autoRetry, calls } = input;
  const limits = config.runner;
  switch (result.failure) {
    case "not_logged_in":
      return notLoggedInNotice(result, config);
    case "usage_limit":
      return `${input.usageLimit(result.usageLimitResetsAt ?? null)}${result.lastResortSkipped ? lastResortNotice(result.lastResortSkipped) : ""}`;
    case "max_turns":
      return t("agentRuntime.autoRetry.notice.maxTurns", {
        maxTurns: limits.maxTurns,
        effects: effectsClause(calls),
      });
    case "budget":
      return limits.maxBudgetUsdPerRun === null
        ? t("agentRuntime.autoRetry.notice.costLimit", { effects: effectsClause(calls) })
        : t("agentRuntime.autoRetry.notice.costLimitAmount", {
            amount: `$${limits.maxBudgetUsdPerRun.toFixed(2)}`,
            effects: effectsClause(calls),
          });
    case "binary_missing":
      return t("agentRuntime.autoRetry.notice.binaryMissing");
    case "spawn_error":
      return t("agentRuntime.autoRetry.notice.spawnError");
    case "startup_timeout":
    case "tools_unavailable":
      // The automatic retry already happened (the model never even ran).
      if (autoRetry !== "retried") {
        return t("agentRuntime.autoRetry.notice.notStarted", {
          reason: reasonForUser(result.failure, limits),
        });
      }
      break;
    default:
      break;
  }
  const reason = reasonForUser(result.failure, limits);
  const effects = effectsClause(calls);
  switch (autoRetry) {
    case "paused":
      return t("agentRuntime.autoRetry.notice.pausedNoRetry", { reason, effects });
    case "approval_pending":
      return t("agentRuntime.autoRetry.notice.approvalPending", { reason, effects });
    case "retried":
      return t("agentRuntime.autoRetry.notice.retriedFailed", { reason, effects });
    default:
      return t("agentRuntime.autoRetry.notice.failed", { reason, effects });
  }
}
