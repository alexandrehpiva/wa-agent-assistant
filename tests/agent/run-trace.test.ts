import { describe, expect, it } from "vitest";
import {
  buildRunTrace,
  formatRunTrace,
  runsSummaryLine,
  summarizeRuns,
  toolSummaryFromDuration,
  traceListRow,
} from "../../src/agent/run-trace.js";
import type { RunRecord } from "../../src/core/agent-ports.js";
import { candidate, createHarness } from "./pipeline/helpers.js";

const SP = "America/Sao_Paulo";
/** 2026-12-07 15:30:00 UTC = 12:30 in Sao Paulo. */
const T0 = Date.parse("2026-12-07T15:30:00Z");

const run = (over: Partial<RunRecord> = {}): RunRecord => ({
  runId: "run_1",
  triggerKind: "phone",
  inboxIds: ["M1"],
  startedAt: T0,
  endedAt: T0 + 4_200,
  status: "ok",
  claudeSessionId: "s1",
  model: "sonnet",
  numTurns: 2,
  costUsd: 0.01,
  failure: null,
  tainted: false,
  delegatedSessionId: null,
  ...over,
});

describe("own-chat run trace: tool recording", () => {
  it("Given a run that calls a tool that works and one that fails, When it ends, Then agent_run_tools has name, result and duration and nothing else", async () => {
    const h = createHarness();
    h.runner.enqueue({
      events: [
        {
          type: "tool_use",
          toolUseId: "t1",
          name: "mcp__wa__wa_get_messages",
          input: { query: "segredo da Maria" },
        },
        { type: "tool_result", toolUseId: "t1", isError: false },
        { type: "tool_use", toolUseId: "t2", name: "mcp__wa__wa_send_text", input: { text: "hi" } },
        { type: "tool_result", toolUseId: "t2", isError: true },
      ],
    });

    await h.send(candidate());
    await h.drain();

    const stored = run_tools(h);
    expect(stored.map((t) => [t.toolName, t.decision])).toEqual([
      ["mcp__wa__wa_get_messages", "ok"],
      ["mcp__wa__wa_send_text", "error"],
    ]);
    expect(JSON.stringify(stored)).not.toContain("segredo da Maria");
    expect(stored.every((t) => t.summary?.startsWith("ms="))).toBe(true);
  });

  it("Given a tool_use that never gets a result, When the run ends, Then nothing is recorded for it", async () => {
    const h = createHarness();
    h.runner.enqueue({
      events: [{ type: "tool_use", toolUseId: "t1", name: "mcp__wa__wa_get_chat", input: {} }],
    });

    await h.send(candidate());
    await h.drain();

    expect(run_tools(h)).toEqual([]);
  });

  it("Given a finished run that replied, When the store is asked, Then listSince and replyPartsOf see the run and its reply", async () => {
    const h = createHarness();
    await h.send(candidate());
    await h.drain();

    const [only] = h.store.runs.listSince(0, 10);
    expect(only?.status).toBe("ok");
    expect(h.store.runs.replyPartsOf(only?.runId ?? "")).toBe(1);
    expect(h.store.runs.listSince(Number.MAX_SAFE_INTEGER, 10)).toEqual([]);
  });
});

function run_tools(h: ReturnType<typeof createHarness>) {
  const [last] = h.store.runs.list(1);
  return h.store.runs.toolsOf(last?.runId ?? "");
}

describe("own-chat run trace: run view", () => {
  const tools = [
    {
      n: 1,
      at: T0 + 100,
      toolName: "mcp__wa__wa_get_messages",
      decision: "ok",
      summary: toolSummaryFromDuration(900),
    },
    {
      n: 2,
      at: T0 + 1_000,
      toolName: "mcp__wa__wa_send_text",
      decision: "error",
      summary: toolSummaryFromDuration(120),
    },
  ];

  it("Given a run with two tools and a reply, When shown in Sao Paulo, Then it has local time, trigger, duration, each tool and the reply", () => {
    const text = formatRunTrace(buildRunTrace(run(), tools, 2), SP);

    expect(text).toContain("started    2026-12-07 12:30:00");
    expect(text).toContain("trigger    phone");
    expect(text).toContain("took       4.2s");
    expect(text).toContain("reply      sent (2 part(s))");
    expect(text).toContain("12:30:00  mcp__wa__wa_get_messages  ok  0.9s");
    expect(text).toContain("mcp__wa__wa_send_text  error  0.1s");
    expect(text).not.toContain("15:30");
  });

  it("Given a run with no reply and a failure, When listed, Then the row says not sent and carries only the failure type", () => {
    const row = traceListRow(
      buildRunTrace(run({ status: "error", failure: "timeout", endedAt: null }), [], 0),
      SP,
    );

    expect(row).toMatchObject({ reply: "no", status: "error (timeout)", took: "-", tools: "0" });
  });

  it("Given a legacy tool row without a duration, When viewed, Then the duration is a dash", () => {
    const trace = buildRunTrace(run(), [{ n: 1, at: T0, toolName: "x", decision: "auto", summary: null }], 0);

    expect(trace.tools[0]).toMatchObject({ outcome: "ok", durationMs: null });
    expect(formatRunTrace(trace, SP)).toContain("x  ok  -");
  });
});

describe("own-chat run trace: doctor summary", () => {
  const day = 24 * 3_600_000;

  it("Given runs in and out of the last 24 hours with one failure, When summarized, Then only the recent ones count and the last error is just its type", () => {
    const runs = [
      run({ runId: "a", startedAt: T0 }),
      run({ runId: "b", startedAt: T0 + 1_000, status: "error", failure: "timeout" }),
      run({ runId: "c", startedAt: T0 + 2_000 }),
      run({ runId: "old", startedAt: T0 - 2 * day, status: "error", failure: "spawn_error" }),
    ];

    const summary = summarizeRuns(runs, T0 - 1);

    expect(summary).toMatchObject({ runs: 3, failed: 1, latestFailed: false });
    expect(summary.lastFailure?.kind).toBe("timeout");
    expect(runsSummaryLine(summary, SP)).toBe(
      "3 run(s) in the last 24 hours, 1 failed, last error: timeout (12-07 12:30)",
    );
  });

  it("Given no runs, When summarized, Then the line says there are none", () => {
    expect(runsSummaryLine(summarizeRuns([], 0), SP)).toBe("no runs in the last 24 hours");
  });

  it("Given the newest run failed, When summarized, Then latestFailed is true", () => {
    const summary = summarizeRuns([run({ status: "error", failure: "killed" })], 0);

    expect(summary.latestFailed).toBe(true);
  });
});
