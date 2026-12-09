/**
 * Trace of the runs in the owner's own chat. For each tool call it records only name, outcome and duration in
 * `agent_run_tools` (never an argument, message text or tool result), and builds the `RunTrace` view that
 * `wa agent trace list|show` and the `wa doctor` summary display.
 */

import type { RunRecord, RunTrace, RunTraceTool } from "../core/agent-ports.js";
import { isoLocal } from "../core/text.js";
import { t } from "../i18n/index.js";
import type { RunToolRow } from "./store/index.js";

/** Outcome of a tool call, stored in `agent_run_tools.decision`. */
export enum ToolOutcome {
  Ok = "ok",
  Error = "error",
}

const DURATION_PREFIX = "ms=";

/** `agent_run_tools.summary` holds only the duration, in this fixed format. */
export function toolSummaryFromDuration(ms: number): string {
  return `${DURATION_PREFIX}${Math.max(0, Math.round(ms))}`;
}

function durationFromSummary(summary: string | null): number | null {
  if (summary === null || !summary.startsWith(DURATION_PREFIX)) return null;
  const ms = Number(summary.slice(DURATION_PREFIX.length));
  return Number.isFinite(ms) ? ms : null;
}

export function toTraceTool(row: RunToolRow): RunTraceTool {
  return {
    name: row.toolName,
    outcome: row.decision === ToolOutcome.Error ? "error" : "ok",
    durationMs: durationFromSummary(row.summary),
    at: row.at,
  };
}

export function buildRunTrace(run: RunRecord, tools: readonly RunToolRow[], replyParts: number): RunTrace {
  return {
    runId: run.runId,
    trigger: run.triggerKind,
    model: run.model,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    durationMs: run.endedAt === null ? null : Math.max(0, run.endedAt - run.startedAt),
    status: run.status,
    failure: run.failure,
    replyParts,
    tools: tools.map(toTraceTool),
  };
}

/** Doctor summary: runs of the last 24 h, failures and the last error (kind only). */
export interface RunsSummary {
  runs: number;
  failed: number;
  lastFailure: { at: number; kind: string } | null;
  /** The most recent run ended with an error. */
  latestFailed: boolean;
}

export function summarizeRuns(runs: readonly RunRecord[], sinceMs: number): RunsSummary {
  const recent = runs.filter((r) => r.startedAt >= sinceMs).sort((a, b) => b.startedAt - a.startedAt);
  const failed = recent.filter((r) => r.status === "error");
  const last = failed[0];
  return {
    runs: recent.length,
    failed: failed.length,
    lastFailure: last ? { at: last.startedAt, kind: last.failure ?? "unknown" } : null,
    latestFailed: recent[0]?.status === "error",
  };
}

const seconds = (ms: number | null): string => (ms === null ? "-" : `${(ms / 1000).toFixed(1)}s`);

/** Local time (`YYYY-MM-DD HH:MM:SS`) in the configured time zone. */
export function traceClock(ms: number, timeZone: string | null): string {
  return isoLocal(ms, timeZone).slice(0, 19).replace("T", " ");
}

/** Rows of `wa agent trace list`. */
export function traceListRow(trace: RunTrace, timeZone: string | null): Record<string, string> {
  const failedTools = trace.tools.filter((x) => x.outcome === "error").length;
  return {
    run: trace.runId,
    started: traceClock(trace.startedAt, timeZone),
    trigger: trace.trigger,
    took: seconds(trace.durationMs),
    status: trace.failure ? `${trace.status} (${trace.failure})` : trace.status,
    tools:
      failedTools > 0
        ? t("agentRuntime.runTrace.toolsWithErrors", { count: trace.tools.length, failed: failedTools })
        : String(trace.tools.length),
    reply:
      trace.replyParts > 0 ? t("agentRuntime.runTrace.replySentCount", { count: trace.replyParts }) : "no",
  };
}

/** One line of `wa agent trace show`: the label padded to 11 columns (one more space when the label is longer). */
function labeled(label: string, value: string): string {
  return `${label.padEnd(Math.max(11, label.length + 1))}${value}`;
}

/** Text of `wa agent trace show`: the run header and the tools in order (never message content). */
export function formatRunTrace(trace: RunTrace, timeZone: string | null): string {
  const head = [
    labeled(t("agentRuntime.runTrace.labels.run"), trace.runId),
    labeled(t("agentRuntime.runTrace.labels.started"), traceClock(trace.startedAt, timeZone)),
    labeled(t("agentRuntime.runTrace.labels.trigger"), trace.trigger),
    labeled(t("agentRuntime.runTrace.labels.model"), trace.model ?? "-"),
    labeled(t("agentRuntime.runTrace.labels.took"), seconds(trace.durationMs)),
    labeled(
      t("agentRuntime.runTrace.labels.status"),
      `${trace.status}${trace.failure ? ` (${trace.failure})` : ""}`,
    ),
    labeled(
      t("agentRuntime.runTrace.labels.reply"),
      trace.replyParts > 0
        ? t("agentRuntime.runTrace.replySentParts", { count: trace.replyParts })
        : t("agentRuntime.runTrace.replyNotSent"),
    ),
    labeled(t("agentRuntime.runTrace.labels.tools"), String(trace.tools.length)),
  ];
  const calls = trace.tools.map(
    (x, i) =>
      `  ${String(i + 1).padStart(2)}. ${traceClock(x.at, timeZone).slice(11)}  ${x.name}  ${x.outcome}  ${seconds(x.durationMs)}`,
  );
  return [...head, ...calls].join("\n");
}

/** Line for `wa doctor`. */
export function runsSummaryLine(s: RunsSummary, timeZone: string | null): string {
  if (s.runs === 0) return t("agentRuntime.runTrace.noRuns");
  const last = s.lastFailure
    ? t("agentRuntime.runTrace.lastError", {
        kind: s.lastFailure.kind,
        time: traceClock(s.lastFailure.at, timeZone).slice(5, 16),
      })
    : "";
  return t("agentRuntime.runTrace.summary", { runs: s.runs, failed: s.failed, last });
}
