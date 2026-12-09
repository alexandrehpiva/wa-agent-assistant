import { describe, expect, it } from "vitest";
import {
  extractErrorCode,
  NdjsonLineReader,
  parseTeamsLine,
  StderrTail,
  TEAMS_LINE_MAX_BYTES,
} from "../../../src/watch/teams/events.js";

function eventLine(over: Record<string, unknown> = {}, chat: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schema: "teams/event@1",
    id: "work|19:abc@thread.v2|m1|v1|message.created",
    kind: "message.created",
    account: "work",
    occurredAt: "2026-12-08T12:00:00.000Z",
    chat: { id: "19:abc@thread.v2", type: "group", topic: "Topic secret" },
    message: {
      id: "m1",
      version: "v1",
      from: { userId: "u1", displayName: "Carol Example", tenantId: null },
      fromSelf: false,
      text: "confidential text",
      mentionsSelf: true,
      replyToId: null,
    },
    ...over,
    ...(Object.keys(chat).length > 0 ? { chat: { id: "19:abc@thread.v2", type: "group", ...chat } } : {}),
  });
}

describe("parseTeamsLine: events", () => {
  it("given a valid event, when parsed, then it becomes a TeamsInboundEvent without text, topic or author", () => {
    const parsed = parseTeamsLine(eventLine());
    expect(parsed).toEqual({
      kind: "event",
      event: {
        id: "work|19:abc@thread.v2|m1|v1|message.created",
        kind: "message.created",
        account: "work",
        chatId: "19:abc@thread.v2",
        chatType: "group",
        occurredAt: Date.parse("2026-12-08T12:00:00.000Z"),
        fromSelf: false,
        mentionsSelf: true,
      },
    });
    const serialized = JSON.stringify(parsed);
    expect(serialized).not.toContain("confidencial");
    expect(serialized).not.toContain("Carol");
    expect(serialized).not.toContain("Segredo");
  });

  it("given an event with a new optional field, when parsed, then it is still accepted (additive contract)", () => {
    expect(parseTeamsLine(eventLine({ novoCampo: { x: 1 } })).kind).toBe("event");
  });

  it("given a chat type outside the known set, when parsed, then it becomes unknown", () => {
    const parsed = parseTeamsLine(eventLine({}, { type: "holograma" }));
    expect(parsed).toMatchObject({ kind: "event", event: { chatType: "unknown" } });
  });

  it("given an invalid occurredAt, when parsed, then it is invalid_shape", () => {
    expect(parseTeamsLine(eventLine({ occurredAt: "ontem" }))).toEqual({
      kind: "invalid",
      reason: "invalid_shape",
    });
    expect(parseTeamsLine(eventLine({ occurredAt: "2026-13-45T99:00:00Z" }))).toEqual({
      kind: "invalid",
      reason: "invalid_shape",
    });
  });

  it("given a system chat 48:notes, when parsed, then it is discarded as invalid_shape", () => {
    expect(parseTeamsLine(eventLine({}, { id: "48:notes", type: "self" }))).toEqual({
      kind: "invalid",
      reason: "invalid_shape",
    });
  });

  it("given a missing required field or a bad account alias, when parsed, then it is invalid_shape", () => {
    expect(parseTeamsLine(eventLine({ message: { text: "x" } }))).toEqual({
      kind: "invalid",
      reason: "invalid_shape",
    });
    expect(parseTeamsLine(eventLine({ account: "Conta Ruim!" }))).toEqual({
      kind: "invalid",
      reason: "invalid_shape",
    });
  });
});

describe("parseTeamsLine: cursor line and invalid lines", () => {
  const cursor = (over: Record<string, unknown> = {}) =>
    JSON.stringify({
      schema: "teams/cursor@1",
      account: "work",
      cursor: "abc_DEF-123",
      gap: false,
      at: "2026-12-08T12:00:01.000Z",
      ...over,
    });

  it("given a cursor line, when parsed, then account, cursor and gap come through", () => {
    expect(parseTeamsLine(cursor({ gap: true }))).toEqual({
      kind: "cursor",
      account: "work",
      cursor: "abc_DEF-123",
      gap: true,
    });
  });

  it("given a cursor line with an empty cursor or a non-boolean gap, when parsed, then it is invalid_shape", () => {
    expect(parseTeamsLine(cursor({ cursor: "" }))).toEqual({ kind: "invalid", reason: "invalid_shape" });
    expect(parseTeamsLine(cursor({ gap: "no" }))).toEqual({ kind: "invalid", reason: "invalid_shape" });
  });

  it("given another contract version, when parsed, then it is contract_changed (event and cursor)", () => {
    expect(parseTeamsLine(eventLine({ schema: "teams/event@2" }))).toEqual({
      kind: "invalid",
      reason: "contract_changed",
    });
    expect(parseTeamsLine(cursor({ schema: "teams/cursor@2" }))).toEqual({
      kind: "invalid",
      reason: "contract_changed",
    });
  });

  it("given a foreign schema, a missing schema or an array, when parsed, then the reason is enumerated", () => {
    expect(parseTeamsLine(JSON.stringify({ schema: "outra-coisa@1" }))).toEqual({
      kind: "invalid",
      reason: "unknown_schema",
    });
    expect(parseTeamsLine(JSON.stringify({ x: 1 }))).toEqual({ kind: "invalid", reason: "unknown_schema" });
    expect(parseTeamsLine("[1,2]")).toEqual({ kind: "invalid", reason: "invalid_shape" });
    expect(parseTeamsLine("42")).toEqual({ kind: "invalid", reason: "invalid_shape" });
  });

  it("given text that is not JSON, when parsed, then it is not_json and the line is not echoed", () => {
    const parsed = parseTeamsLine("this is not json: confidential text");
    expect(parsed).toEqual({ kind: "invalid", reason: "not_json" });
  });

  it("given a line above the limit, when parsed, then it is too_long before any JSON parsing", () => {
    const huge = `{"schema":"teams/cursor@1","pad":"${"x".repeat(TEAMS_LINE_MAX_BYTES)}"}`;
    expect(parseTeamsLine(huge)).toEqual({ kind: "invalid", reason: "too_long" });
  });

  it("given a cursor of several KB below the limit, when parsed, then it is accepted", () => {
    const parsed = parseTeamsLine(cursor({ cursor: "c".repeat(8 * 1024) }));
    expect(parsed.kind).toBe("cursor");
  });
});

describe("NdjsonLineReader", () => {
  it("given lines split across chunks, when fed, then whole lines come out in order", () => {
    const reader = new NdjsonLineReader();
    expect(reader.feed(Buffer.from('{"a":1}\n{"b'))).toEqual([{ kind: "line", text: '{"a":1}' }]);
    expect(reader.feed(Buffer.from('":2}\r\n'))).toEqual([{ kind: "line", text: '{"b":2}' }]);
  });

  it("given a multibyte character split between chunks, when fed, then it is not corrupted", () => {
    const reader = new NdjsonLineReader();
    const bytes = Buffer.from("café\n", "utf8");
    const out = [...reader.feed(bytes.subarray(0, 2)), ...reader.feed(bytes.subarray(2))];
    expect(out).toEqual([{ kind: "line", text: "café" }]);
  });

  it("given a giant line, when fed, then it is dropped up to the newline and the next line survives", () => {
    const reader = new NdjsonLineReader(100);
    const out = [
      ...reader.feed(Buffer.from("x".repeat(60))),
      ...reader.feed(Buffer.from("y".repeat(60))),
      ...reader.feed(Buffer.from(`${"z".repeat(500)}\n{"ok":true}\n`)),
    ];
    expect(out).toEqual([{ kind: "too_long" }, { kind: "line", text: '{"ok":true}' }]);
  });
});

describe("extractErrorCode and StderrTail", () => {
  it("given the Teams CLI's failure format, when extracted, then the code is returned (last matching line)", () => {
    const stderr =
      "log noise\nerror THROTTLED: slow down\nerror NOT_LOGGED_IN: sign in\nhint: run teams login\n";
    expect(extractErrorCode(stderr)).toBe("NOT_LOGGED_IN");
  });

  it("given no line in the format, when extracted, then null (message text is never interpreted)", () => {
    expect(extractErrorCode("not logged in, please log in")).toBeNull();
    expect(extractErrorCode("error: algo deu errado")).toBeNull();
    expect(extractErrorCode("error not_logged_in: lowercase is not a code")).toBeNull();
    expect(extractErrorCode("")).toBeNull();
  });

  it("given more stderr than the cap, when collected, then only the end is kept", () => {
    const tail = new StderrTail(32);
    tail.feed(Buffer.from("a".repeat(100)));
    tail.feed(Buffer.from("\nerror AUTH_ERROR: x\n"));
    expect(tail.text().length).toBeLessThanOrEqual(32);
    expect(extractErrorCode(tail.text())).toBe("AUTH_ERROR");
  });
});
