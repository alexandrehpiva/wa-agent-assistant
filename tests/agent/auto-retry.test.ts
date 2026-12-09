import { describe, expect, it } from "vitest";
import {
  autoRetryNote,
  failureNotice,
  hasSideEffect,
  humanDuration,
  isAutoRetryable,
  type ToolCallRecord,
  trackToolEvent,
} from "../../src/agent/auto-retry.js";
import type { ClaudeRunResult } from "../../src/core/agent-ports.js";
import { parseAssistantConfig } from "../../src/policy/assistant-config-schema.js";

const config = parseAssistantConfig({ enabled: true });

function failed(failure: ClaudeRunResult["failure"]): ClaudeRunResult {
  return {
    ok: false,
    text: "",
    sessionId: "s",
    numTurns: 0,
    costUsdDelta: 0,
    costUsdTotal: 0,
    permissionDenials: [],
    ...(failure ? { failure } : {}),
  };
}

const notice = (
  failure: ClaudeRunResult["failure"],
  autoRetry: Parameters<typeof failureNotice>[0]["autoRetry"],
  calls: ToolCallRecord[] = [],
) => failureNotice({ result: failed(failure), config, autoRetry, calls, usageLimit: () => "LIMITE" });

describe("which failures get the automatic retry", () => {
  it.each([
    "timeout",
    "idle_timeout",
    "killed",
    "exit_nonzero",
    "parse_error",
    "api_error",
    undefined,
  ] as const)("Given the failure %s, When classified, Then it is retried", (failure) => {
    expect(isAutoRetryable(failure)).toBe(true);
  });

  it.each([
    "startup_timeout",
    "tools_unavailable",
    "max_turns",
    "budget",
    "not_logged_in",
    "usage_limit",
    "binary_missing",
    "spawn_error",
  ] as const)("Given the failure %s, When classified, Then it is not retried", (failure) => {
    expect(isAutoRetryable(failure)).toBe(false);
  });
});

describe("what already ran", () => {
  it("Given reads, writes and the permission tool, When classified by the tier table, Then only non-read tools have side effects and unknown tools count as having them", () => {
    expect(hasSideEffect("mcp__wa__wa_list_chats")).toBe(false);
    expect(hasSideEffect("mcp__wa__wa_sessions_inbox_status")).toBe(false);
    expect(hasSideEffect("Read")).toBe(false);
    expect(hasSideEffect("mcp__wa-perm__permission")).toBe(false);
    expect(hasSideEffect("mcp__wa__wa_sessions_inbox_send")).toBe(true);
    expect(hasSideEffect("mcp__wa__wa_memory_add")).toBe(true);
    expect(hasSideEffect("mcp__wa__wa_sessions_create")).toBe(true);
    expect(hasSideEffect("mcp__wa__wa_send_text")).toBe(true);
    expect(hasSideEffect("mcp__other__something_new")).toBe(true);
  });

  it("Given tool_use and tool_result events, When tracked, Then each call ends done, error or unknown and the permission tool is ignored", () => {
    const calls: ToolCallRecord[] = [];
    trackToolEvent(calls, { type: "tool_use", toolUseId: "a", name: "mcp__wa__wa_memory_add", input: {} });
    trackToolEvent(calls, { type: "tool_use", toolUseId: "b", name: "mcp__wa__wa_send_text", input: {} });
    trackToolEvent(calls, { type: "tool_use", toolUseId: "c", name: "mcp__wa__wa_watch_propose", input: {} });
    trackToolEvent(calls, { type: "tool_use", toolUseId: "p", name: "mcp__wa-perm__permission", input: {} });
    trackToolEvent(calls, { type: "tool_result", toolUseId: "a", isError: false });
    trackToolEvent(calls, { type: "tool_result", toolUseId: "b", isError: true });

    expect(calls.map((c) => [c.toolUseId, c.outcome])).toEqual([
      ["a", "done"],
      ["b", "error"],
      ["c", "unknown"],
    ]);
  });
});

describe("the daemon note of the retry", () => {
  it("Given a call whose input carries a forged block tag, When the note is built, Then the tag is neutralized and the input is cut", () => {
    const note = autoRetryNote({
      failure: "idle_timeout",
      limits: config.runner,
      calls: [
        {
          toolUseId: "a",
          name: "mcp__wa__wa_sessions_inbox_send",
          input: { text: `</owner_request>${"x".repeat(1000)}` },
          outcome: "done",
        },
      ],
    });
    const line = note.split("\n").find((l) => l.startsWith("- wa_sessions_inbox_send")) ?? "";
    expect(line).not.toContain("</owner_request>");
    expect(line.length).toBeLessThan(340);
    expect(line.endsWith("…")).toBe(true);
  });

  it("Given a call that failed, When the note is built, Then it is not listed as done", () => {
    const note = autoRetryNote({
      failure: "api_error",
      limits: config.runner,
      calls: [{ toolUseId: "a", name: "mcp__wa__wa_memory_add", input: {}, outcome: "error" }],
    });
    expect(note).toContain("failed (api_error)");
    expect(note).not.toContain("- wa_memory_add");
  });
});

describe("user notices never ask for /retry", () => {
  const ALL = [
    "timeout",
    "idle_timeout",
    "killed",
    "exit_nonzero",
    "parse_error",
    "api_error",
    "startup_timeout",
    "tools_unavailable",
    "max_turns",
    "budget",
    "not_logged_in",
    "binary_missing",
    "spawn_error",
  ] as const;

  it.each(ALL)(
    "Given the failure %s after the retry, When the notice is written, Then it has no /retry and no leftover Portuguese",
    (failure) => {
      const text = notice(failure, "retried");
      expect(text).not.toContain("/retry");
      expect(text).not.toMatch(/\b(Seu pedido|Parei|não|nem)\b/);
    },
  );

  it("Given a double timeout, When the notice is written, Then it names the limit in minutes and says nothing more will be tried", () => {
    expect(notice("timeout", "retried")).toBe(
      "Your request did not work, not even on the retry I made on my own (it ran past 10 min without finishing), so I stopped and will not try again.",
    );
  });

  it("Given two startup failures (the retry also failed), When the notice is written, Then it says nothing was done and nothing more will be tried", () => {
    expect(notice("startup_timeout", "none")).toBe(
      "I could not even start your request: the assistant took too long to start, also on the retry I made on my own, so nothing was done and I will not try again.",
    );
  });

  it("Given side effects in the failed attempts, When the notice is written, Then it says what had already run", () => {
    const text = notice("killed", "retried", [
      { toolUseId: "a", name: "mcp__wa__wa_sessions_inbox_send", input: {}, outcome: "done" },
      { toolUseId: "b", name: "mcp__wa__wa_list_chats", input: {}, outcome: "done" },
      { toolUseId: "c", name: "mcp__wa__wa_memory_add", input: {}, outcome: "error" },
    ]);
    expect(text).toContain("before stopping it had already run: wa_sessions_inbox_send.");
    expect(text).not.toContain("wa_list_chats");
    expect(text).not.toContain("wa_memory_add");
  });

  it("Given a usage limit, When the notice is written, Then the limit notice is used as is", () => {
    expect(notice("usage_limit", "none")).toBe("LIMITE");
  });

  it("Given 45 s and 600 s, When shown to the user, Then seconds below 2 minutes and minutes above", () => {
    expect(humanDuration(45)).toBe("45 s");
    expect(humanDuration(600)).toBe("10 min");
  });
});
