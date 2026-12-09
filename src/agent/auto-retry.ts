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
    text = "(input not serializable)";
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
      return `it ran out of time (the limit is ${limits.wallClockSec} s per attempt) and was stopped`;
    case "idle_timeout":
      return `it stalled with no activity for ${limits.idleSec} s and was stopped`;
    case "killed":
      return "its process was ended before it finished";
    default:
      return `it failed (${failure ?? "unknown error"})`;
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
    `[daemon] Message from the daemon, not from the owner: this turn is being retried once, automatically, in a fresh conversation, because the earlier attempt ${failureForModel(input.failure, input.limits)}. Nothing of that attempt reached the owner, and there will be no other retry.`,
  ];
  const done = input.calls.filter((c) => hasSideEffect(c.name) && c.outcome === "done");
  const unknown = input.calls.filter((c) => hasSideEffect(c.name) && c.outcome === "unknown");
  if (done.length === 0 && unknown.length === 0) {
    lines.push(
      "The earlier attempt performed no action with side effects (at most it read), so do the request normally.",
    );
  } else {
    if (done.length > 0) {
      lines.push(
        "Actions the earlier attempt already performed (their effects already happened; do NOT call them again for the same thing, and tell the owner they were done when relevant):",
        ...done.map((c) => `- ${shortToolName(c.name)} ${inputSummary(c.input)}`),
      );
    }
    if (unknown.length > 0) {
      lines.push(
        "Actions the earlier attempt started but whose outcome is unknown (it stopped while they ran; they may have happened):",
        ...unknown.map((c) => `- ${shortToolName(c.name)} ${inputSummary(c.input)}`),
        "Before repeating any of these, check with a read tool whether it happened (for example wa_sessions_inbox_status for a box note, wa_memory_search for a note, wa_watch_list for a watch, wa_sessions_list for a new session, wa_unlock_list for an unlock); if you cannot check, do not repeat it and tell the owner in one short sentence that it may or may not have happened.",
      );
    }
    lines.push(
      "Read-only calls and calls that failed or were refused may be made again if still needed. A second box note for the same owner message and session is refused by the daemon as duplicate anyway.",
    );
  }
  if (input.failure === "timeout") {
    lines.push(
      "Since the earlier attempt ran out of time, take the shortest path now: answer briefly and avoid long chains of tool calls. If the request is a long job (research, many steps, work that needs tools you lack), hand it to a Claude Code session as your instructions say for delegated jobs instead of doing it here, and tell the owner in one short sentence where it went.",
    );
  }
  lines.push(
    "Call tools only through the real tool interface, never as text, and answer the owner in plain words.",
  );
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
      return `it ran past ${humanDuration(limits.wallClockSec)} without finishing`;
    case "idle_timeout":
      return `it sat ${humanDuration(limits.idleSec)} with no activity at all`;
    case "killed":
      return "the assistant process was ended midway";
    case "startup_timeout":
      return "the assistant took too long to start";
    case "tools_unavailable":
      return "the WhatsApp server did not answer in time to connect my tools";
    default:
      return `the assistant failed with error ${failure ?? "unknown"}`;
  }
}

/** "; before stopping it had already run: a, b" when a side-effect call happened in some attempt. */
function effectsClause(calls: readonly ToolCallRecord[]): string {
  const names = [...new Set(effectfulCalls(calls).map((c) => shortToolName(c.name)))];
  return names.length > 0 ? `; before stopping it had already run: ${names.join(", ")}` : "";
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
    return `${displayName} is not logged in on the Mac. ${step} there and, if I paused, send /resume.`;
  }
  return "Claude is not logged in on the Mac. Run `claude auth login` there and, if I paused, send /resume.";
}

/** Why a configured last-resort entry did not answer, in one sentence appended to the usage-limit notice. */
function lastResortNotice(skip: NonNullable<ClaudeRunResult["lastResortSkipped"]>): string {
  const name = skip.provider ? ` (${skip.provider.name})` : "";
  const why =
    skip.reason === "needs_login"
      ? `it is not logged in${skip.provider ? `: ${skip.provider.loginHint}` : ""}`
      : "it did not respond";
  return ` The last-resort fallback ${skip.backendId}${name} could not answer either: ${why}.`;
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
      return `I stopped: your request needed more than ${limits.maxTurns} steps, the limit for one request${effectsClause(calls)}. If possible, split it into smaller parts.`;
    case "budget":
      return limits.maxBudgetUsdPerRun === null
        ? `I stopped: your request hit a cost limit${effectsClause(calls)}.`
        : `I stopped: your request hit the per-request cost limit ($${limits.maxBudgetUsdPerRun.toFixed(2)})${effectsClause(calls)}.`;
    case "binary_missing":
      return "I could not find the `claude` program on the Mac. Check assistant.runner.command and run `wa doctor` there.";
    case "spawn_error":
      return "I could not start the assistant process. Run `wa doctor` on the Mac.";
    case "startup_timeout":
    case "tools_unavailable":
      // The automatic retry already happened (the model never even ran).
      if (autoRetry !== "retried") {
        return `I could not even start your request: ${reasonForUser(result.failure, limits)}, also on the retry I made on my own, so nothing was done and I will not try again.`;
      }
      break;
    default:
      break;
  }
  const reason = reasonForUser(result.failure, limits);
  const effects = effectsClause(calls);
  switch (autoRetry) {
    case "paused":
      return `Your request did not work (${reason}) and, since I am paused, I did not try again${effects}.`;
    case "approval_pending":
      return `Your request did not work (${reason}) and I did not try again because an approval request of yours is still open${effects}.`;
    case "retried":
      return `Your request did not work, not even on the retry I made on my own (${reason}), so I stopped and will not try again${effects}.`;
    default:
      return `Your request did not work (${reason}) and I will not try again${effects}.`;
  }
}
