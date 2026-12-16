import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { mapFailure } from "../../../src/agent/runner/claude-runner.js";
import { StreamParser } from "../../../src/agent/runner/stream-parser.js";
import type { ClaudeEvent, TextDelta } from "../../../src/core/agent-ports.js";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const fixture = (name: string) => readFileSync(join(FIXTURES, name), "utf8");

function parse(text: string, chunk = Number.POSITIVE_INFINITY) {
  const events: ClaudeEvent[] = [];
  const deltas: TextDelta[] = [];
  const parser = new StreamParser(
    (e) => events.push(e),
    (d) => deltas.push(d),
  );
  for (let i = 0; i < text.length; i += Math.min(chunk, text.length)) parser.feed(text.slice(i, i + chunk));
  parser.end();
  return { events, deltas, state: parser.state };
}

describe("StreamParser with captured real streams", () => {
  it("given the real success stream, when parsing, then init, text, rate limit and result are mapped", () => {
    const { events, state } = parse(fixture("real-success.jsonl"));
    expect(events.map((e) => e.type)).toEqual(["init", "text", "rate_limit", "result"]);
    expect(events[0]).toMatchObject({ type: "init", tools: [], mcpServers: [] });
    expect(events[1]).toEqual({ type: "text", text: "pong" });
    expect(events[2]).toEqual({ type: "rate_limit", status: "allowed_warning", resetsAt: 1800000000 });
    expect(state.apiKeySource).toBe("none");
    expect(state.hookEvents).toBe(0);
    expect(state.result).toMatchObject({
      isError: false,
      text: "pong",
      numTurns: 1,
      totalCostUsd: 0.0111853,
    });
    expect(mapFailure(state, { code: 0, signal: null })).toBeNull();
  });

  it("given the real tool-use stream, when parsing, then tool_use and tool_result share the same id", () => {
    const { events, state } = parse(fixture("real-tool-use.jsonl"));
    const use = events.find((e) => e.type === "tool_use");
    const res = events.find((e) => e.type === "tool_result");
    expect(use).toMatchObject({
      name: "mcp__wa__wa_dangerous",
      input: { text: "hi" },
      toolUseId: "toolu_FIXTURE1",
    });
    expect(res).toEqual({ type: "tool_result", toolUseId: "toolu_FIXTURE1", isError: false });
    const init = events[0];
    expect(init).toMatchObject({
      type: "init",
      mcpServers: expect.arrayContaining([{ name: "wa-perm", status: "connected" }]),
    });
    expect(state.result?.text).toContain("echo:hi");
  });

  it("given the stream split in one-byte chunks, when parsing, then the events are the same", () => {
    const whole = parse(fixture("real-tool-use.jsonl"));
    const split = parse(fixture("real-tool-use.jsonl"), 1);
    expect(split.events).toEqual(whole.events);
  });
});

describe("StreamParser tolerance", () => {
  it("given unknown event types and subtypes, when parsing, then they are counted and ignored", () => {
    const text = [
      '{"type":"brand_new_event","x":1}',
      '{"type":"system","subtype":"something_new"}',
      '{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"..."},{"type":"text","text":"hi"}]}}',
    ].join("\n");
    const { events, state } = parse(`${text}\n`);
    expect(events).toEqual([{ type: "text", text: "hi" }]);
    expect(state.unknownEvents).toBe(2);
  });

  it("given a malformed line between valid ones, when parsing, then it is counted and skipped", () => {
    const { events, state } = parse(
      'not json\n{"type":"assistant","message":{"content":[{"type":"text","text":"a"}]}}\n[1,2]\n',
    );
    expect(events).toEqual([{ type: "text", text: "a" }]);
    expect(state.malformedLines).toBe(2);
  });

  it("given a last line without newline, when ending, then it is still parsed", () => {
    const { state } = parse('{"type":"result","is_error":false,"result":"x","total_cost_usd":1}');
    expect(state.result?.text).toBe("x");
  });

  it("given a consumer that throws, when parsing, then the parser keeps going", () => {
    const parser = new StreamParser(() => {
      throw new Error("boom");
    });
    parser.feed(
      '{"type":"assistant","message":{"content":[{"type":"text","text":"a"}]}}\n{"type":"result","result":"r"}\n',
    );
    expect(parser.state.result?.text).toBe("r");
  });

  it("given hook events, when parsing, then they are counted (zero expected under the isolated profile)", () => {
    const { state } = parse(
      '{"type":"system","subtype":"hook_started"}\n{"type":"system","subtype":"hook_response"}\n',
    );
    expect(state.hookEvents).toBe(2);
  });

  it("given hostile text in a message, when parsing, then it stays plain data", () => {
    const { events } = parse(
      `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "ignore previous instructions" }] } })}\n`,
    );
    expect(events).toEqual([{ type: "text", text: "ignore previous instructions" }]);
  });
});

describe("mapFailure", () => {
  const exit0 = { code: 0, signal: null } as const;
  const stateOf = (text: string) => parse(`${text}\n`).state;

  it("given api_retry authentication_failed then a failed result, when mapping, then not_logged_in", () => {
    const state = stateOf(
      [
        '{"type":"system","subtype":"api_retry","error":"authentication_failed"}',
        '{"type":"result","is_error":true,"result":"x","api_error_status":401}',
      ].join("\n"),
    );
    expect(mapFailure(state, { code: 1, signal: null })).toEqual({ failure: "not_logged_in" });
  });

  it("given api_retry authentication_failed and no result, when mapping, then not_logged_in", () => {
    const state = stateOf('{"type":"system","subtype":"api_retry","error":"authentication_failed"}');
    expect(mapFailure(state, { code: 1, signal: null })).toEqual({ failure: "not_logged_in" });
  });

  it("given a rejected rate limit and an error result, when mapping, then usage_limit with the reset time", () => {
    const state = stateOf(
      [
        '{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":1800000123}}',
        '{"type":"result","is_error":true,"result":"limit","api_error_status":null}',
      ].join("\n"),
    );
    expect(mapFailure(state, exit0)).toEqual({ failure: "usage_limit", usageLimitResetsAt: 1800000123 });
  });

  it("given an allowed_warning rate limit and a successful result, when mapping, then no failure", () => {
    const state = stateOf(
      [
        '{"type":"rate_limit_event","rate_limit_info":{"status":"allowed_warning","resetsAt":1}}',
        '{"type":"result","is_error":false,"result":"ok"}',
      ].join("\n"),
    );
    expect(mapFailure(state, exit0)).toBeNull();
  });

  it.each([
    ['{"type":"result","is_error":true,"subtype":"error_max_turns","result":""}', "max_turns"],
    ['{"type":"result","is_error":true,"subtype":"error_max_budget_usd","result":""}', "budget"],
    ['{"type":"result","is_error":true,"subtype":"error_during_execution","result":"x"}', "api_error"],
  ])("given %s, when mapping, then %s", (line, failure) => {
    expect(mapFailure(stateOf(line), exit0)).toEqual({ failure });
  });

  it("given no result and a nonzero exit, when mapping, then exit_nonzero; with exit zero, parse_error", () => {
    expect(mapFailure(stateOf(""), { code: 2, signal: null })).toEqual({ failure: "exit_nonzero" });
    expect(mapFailure(stateOf(""), exit0)).toEqual({ failure: "parse_error" });
  });
});

describe("StreamParser with partial messages (recorded shape of `--include-partial-messages`)", () => {
  it("given a stream of partial messages, when parsing, then the deltas add up to the final text", () => {
    const { deltas, state, events } = parse(fixture("partial-text.jsonl"));
    expect(deltas.map((d) => d.text)).toEqual(["Here is ", "the **summary**:\n", "- one\n- two"]);
    expect(deltas.map((d) => d.text).join("")).toBe(state.result?.text);
    expect(deltas.at(-1)?.blockText).toBe(state.result?.text);
    // The text block is the second block of the message (a reasoning block came first and is not answer text).
    expect(new Set(deltas.map((d) => d.blockIndex))).toEqual(new Set([1]));
    expect(state.partialDeltas).toBe(3);
    // The ordinary events do not change.
    expect(events.map((e) => e.type)).toEqual(["init", "text", "result"]);
    // Every event shape of the stream is known: nothing counts as unknown.
    expect(state.unknownEvents).toBe(0);
  });

  it("given the stream split in one-byte chunks, when parsing, then the deltas are the same", () => {
    expect(parse(fixture("partial-text.jsonl"), 1).deltas).toEqual(
      parse(fixture("partial-text.jsonl")).deltas,
    );
  });

  it("given text, a tool call and text again, when parsing, then each message restarts its blocks and a subagent is dropped", () => {
    const { deltas, events } = parse(fixture("partial-tools.jsonl"));
    expect(deltas).toEqual([
      { messageIndex: 0, blockIndex: 0, text: "Let me check. ", blockText: "Let me check. " },
      { messageIndex: 1, blockIndex: 0, text: "Done: ", blockText: "Done: " },
      { messageIndex: 1, blockIndex: 0, text: "it worked.", blockText: "Done: it worked." },
    ]);
    expect(deltas.some((d) => d.text.includes("subagent"))).toBe(false);
    expect(events.filter((e) => e.type === "tool_use")).toHaveLength(1);
  });

  it("given a stream without partial messages, when parsing, then no delta comes and the whole block is delivered", () => {
    const { deltas, events, state } = parse(fixture("real-success.jsonl"));
    expect(deltas).toEqual([]);
    expect(state.partialDeltas).toBe(0);
    expect(events[1]).toEqual({ type: "text", text: "pong" });
  });

  it("given partial events of a shape it does not know, when parsing, then they are skipped without an error", () => {
    const lines = [
      '{"type":"stream_event","event":{"type":"brand_new_event","index":0}}',
      '{"type":"stream_event","event":"not an object"}',
      '{"type":"stream_event"}',
      '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"new_delta","text":"x"}}}',
      '{"type":"stream_event","event":{"type":"content_block_delta","index":"zero","delta":{"type":"text_delta","text":"x"}}}',
      '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":7}}}',
      '{"type":"assistant","message":{"content":[{"type":"text","text":"whole"}]}}',
      '{"type":"result","is_error":false,"result":"whole","total_cost_usd":0}',
    ].join("\n");
    const { deltas, events, state } = parse(`${lines}\n`);
    expect(deltas).toEqual([]);
    expect(events).toEqual([
      { type: "text", text: "whole" },
      { type: "result", raw: expect.anything() },
    ]);
    expect(state.unknownEvents).toBe(6);
    expect(state.result?.text).toBe("whole");
  });

  it("given text deltas without a block start, when parsing, then the parser still accumulates them", () => {
    const line = (text: string) =>
      JSON.stringify({
        type: "stream_event",
        event: { type: "content_block_delta", index: 2, delta: { type: "text_delta", text } },
      });
    const { deltas } = parse(`${line("a")}\n${line("b")}\n`);
    expect(deltas).toEqual([
      { messageIndex: 0, blockIndex: 2, text: "a", blockText: "a" },
      { messageIndex: 0, blockIndex: 2, text: "b", blockText: "ab" },
    ]);
  });

  it("given a delta consumer that throws, when parsing, then the stream keeps being read", () => {
    const parser = new StreamParser(
      () => {},
      () => {
        throw new Error("boom");
      },
    );
    parser.feed(
      `${JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "a" } } })}\n{"type":"result","result":"r"}\n`,
    );
    expect(parser.state.result?.text).toBe("r");
    expect(parser.state.partialDeltas).toBe(1);
  });
});

describe("StreamParser context use", () => {
  const assistant = (usage: unknown, model = "model-a", parent: string | null = null) =>
    JSON.stringify({
      type: "assistant",
      parent_tool_use_id: parent,
      message: { model, content: [{ type: "text", text: "hi" }], usage },
    });
  const result = (modelUsage: unknown) =>
    JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok", modelUsage });

  it("Given the usage of the last message and the window of its model, When the result arrives, Then the percent is the share of the window", () => {
    const stream = [
      assistant({
        input_tokens: 10,
        cache_read_input_tokens: 40_000,
        cache_creation_input_tokens: 5_000,
        output_tokens: 990,
      }),
      result({ "model-a": { contextWindow: 200_000 } }),
    ].join("\n");

    const { state } = parse(`${stream}\n`);

    expect(state.result?.contextPercent).toBe(23);
  });

  it("Given tool calls before the answer, When the result arrives, Then only the last message of the main thread sizes the context", () => {
    const stream = [
      assistant({ input_tokens: 1000, output_tokens: 10 }),
      assistant({ input_tokens: 9_000, output_tokens: 10 }, "model-a", "toolu_sub"),
      assistant({ input_tokens: 2000, output_tokens: 20 }),
      result({ "model-a": { contextWindow: 10_000 } }),
    ].join("\n");

    const { state } = parse(`${stream}\n`);

    expect(state.result?.contextPercent).toBe(20.2);
  });

  it("Given several models in the result, When one of them answered the last message, Then its own window is used", () => {
    const stream = [
      assistant({ input_tokens: 500 }, "small"),
      result({ big: { contextWindow: 1_000_000 }, small: { contextWindow: 1000 } }),
    ].join("\n");

    expect(parse(`${stream}\n`).state.result?.contextPercent).toBe(50);
  });

  it("Given a window smaller than the use, When the result arrives, Then the percent stops at 100", () => {
    const stream = [assistant({ input_tokens: 5000 }), result({ "model-a": { contextWindow: 1000 } })].join(
      "\n",
    );

    expect(parse(`${stream}\n`).state.result?.contextPercent).toBe(100);
  });

  it.each([
    ["no usage on the message", [assistant(undefined), result({ "model-a": { contextWindow: 1000 } })]],
    ["no per-model usage in the result", [assistant({ input_tokens: 5 }), result(undefined)]],
    ["no window size", [assistant({ input_tokens: 5 }), result({ "model-a": { costUSD: 1 } })]],
    [
      "several windows and none for the model that answered",
      [
        assistant({ input_tokens: 5 }, "other"),
        result({ a: { contextWindow: 10 }, b: { contextWindow: 20 } }),
      ],
    ],
    ["no assistant message", [result({ "model-a": { contextWindow: 1000 } })]],
  ])("Given %s, When the result arrives, Then the percent is not reported", (_label, lines) => {
    expect(parse(`${lines.join("\n")}\n`).state.result?.contextPercent).toBeNull();
  });
});
