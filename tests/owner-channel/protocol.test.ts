import { describe, expect, it } from "vitest";
import {
  ErrorCode,
  EventType,
  errorLine,
  eventLine,
  isKnownMethod,
  LIMITS,
  okLine,
  PROTOCOL_VERSION,
  parseCancel,
  parseClientMessage,
  parseHello,
  parseOpenRequest,
  parseVerdict,
  RequestKind,
  VerdictOutcome,
} from "../../src/owner-channel/protocol.js";

const validOpen = {
  kind: "approval_code",
  title: "Allow sending on Teams",
  lines: ["Account: work", "Target: conversation with Alice"],
  authenticatorItem: "teams-cli",
  ttlSeconds: 600,
};

describe("parseClientMessage", () => {
  it("Given a well formed line, When parsed, Then id, method and params come back", () => {
    expect(parseClientMessage({ id: 3, method: "hello", params: { a: 1 } })).toEqual({
      ok: true,
      value: { id: 3, method: "hello", params: { a: 1 } },
    });
  });

  it("Given a line without params, When parsed, Then params default to an empty object", () => {
    expect(parseClientMessage({ id: 1, method: "verdict" })).toEqual({
      ok: true,
      value: { id: 1, method: "verdict", params: {} },
    });
  });

  it.each([
    ["not an object", "x"],
    ["an array", []],
    ["a fractional id", { id: 1.5, method: "hello" }],
    ["a string id", { id: "1", method: "hello" }],
    ["an empty method", { id: 1, method: "" }],
    ["array params", { id: 1, method: "hello", params: [] }],
  ])("Given %s, When parsed, Then bad_request", (_label, raw) => {
    expect(parseClientMessage(raw)).toEqual({ ok: false, code: ErrorCode.BadRequest });
  });

  it("Given method names, When checked, Then only the four of the contract are known", () => {
    expect(["hello", "open_request", "verdict", "cancel_request"].every(isKnownMethod)).toBe(true);
    expect(isKnownMethod("subscribe")).toBe(false);
  });
});

describe("parseHello", () => {
  const hello = { protocol: PROTOCOL_VERSION, provider: { id: "teams-cli", label: "Teams" } };

  it("Given a valid hello, When parsed, Then the provider is returned", () => {
    expect(parseHello(hello)).toEqual({ ok: true, value: { id: "teams-cli", label: "Teams" } });
  });

  it("Given another protocol version, When parsed, Then unsupported_protocol", () => {
    expect(parseHello({ ...hello, protocol: "owner-channel@2" })).toEqual({
      ok: false,
      code: ErrorCode.UnsupportedProtocol,
    });
  });

  it.each([
    ["no protocol", { provider: hello.provider }],
    ["no provider", { protocol: PROTOCOL_VERSION }],
    ["upper case id", { ...hello, provider: { id: "Teams", label: "Teams" } }],
    ["one character id", { ...hello, provider: { id: "t", label: "Teams" } }],
    ["id starting with a dash", { ...hello, provider: { id: "-teams", label: "Teams" } }],
    ["41 character id", { ...hello, provider: { id: "a".repeat(41), label: "Teams" } }],
    ["empty label", { ...hello, provider: { id: "teams", label: "" } }],
    ["41 character label", { ...hello, provider: { id: "teams", label: "x".repeat(41) } }],
  ])("Given %s, When parsed, Then bad_request", (_label, params) => {
    expect(parseHello(params)).toEqual({ ok: false, code: ErrorCode.BadRequest });
  });

  it("Given the limit values, When parsed, Then they are accepted", () => {
    const ok = parseHello({
      protocol: PROTOCOL_VERSION,
      provider: { id: `a${"b".repeat(39)}`, label: "x".repeat(LIMITS.providerLabelMax) },
    });
    expect(ok.ok).toBe(true);
  });
});

describe("parseOpenRequest", () => {
  it("Given a valid request, When parsed, Then it is returned as is", () => {
    expect(parseOpenRequest(validOpen)).toEqual({
      ok: true,
      value: { ...validOpen, kind: RequestKind.ApprovalCode },
    });
  });

  it.each(["one_time_code", "secret", "credentials", "anything"])(
    "Given the kind %s, When parsed, Then unsupported_kind",
    (kind) => {
      expect(parseOpenRequest({ ...validOpen, kind })).toEqual({
        ok: false,
        code: ErrorCode.UnsupportedKind,
      });
    },
  );

  it.each([
    ["no kind", { ...validOpen, kind: undefined }],
    ["empty title", { ...validOpen, title: "" }],
    ["81 character title", { ...validOpen, title: "t".repeat(81) }],
    ["no lines", { ...validOpen, lines: [] }],
    ["9 lines", { ...validOpen, lines: Array.from({ length: 9 }, () => "x") }],
    ["an empty line", { ...validOpen, lines: ["ok", ""] }],
    ["a 161 character line", { ...validOpen, lines: ["x".repeat(161)] }],
    ["a non string line", { ...validOpen, lines: [3] }],
    ["empty item", { ...validOpen, authenticatorItem: "" }],
    ["41 character item", { ...validOpen, authenticatorItem: "i".repeat(41) }],
    ["ttl 59", { ...validOpen, ttlSeconds: 59 }],
    ["ttl 601", { ...validOpen, ttlSeconds: 601 }],
    ["fractional ttl", { ...validOpen, ttlSeconds: 60.5 }],
    ["string ttl", { ...validOpen, ttlSeconds: "600" }],
  ])("Given %s, When parsed, Then bad_request", (_label, params) => {
    expect(parseOpenRequest(params as Record<string, unknown>)).toEqual({
      ok: false,
      code: ErrorCode.BadRequest,
    });
  });

  it("Given the limit values, When parsed, Then they are accepted", () => {
    const ok = parseOpenRequest({
      ...validOpen,
      title: "t".repeat(80),
      lines: Array.from({ length: 8 }, () => "x".repeat(160)),
      authenticatorItem: "i".repeat(40),
      ttlSeconds: 60,
    });
    expect(ok.ok).toBe(true);
  });
});

describe("parseVerdict and parseCancel", () => {
  it.each(Object.values(VerdictOutcome))(
    "Given the outcome %s, When parsed, Then it is accepted",
    (outcome) => {
      expect(parseVerdict({ requestId: "r1", outcome })).toEqual({
        ok: true,
        value: { requestId: "r1", outcome },
      });
    },
  );

  it("Given an unknown outcome or no request id, When parsed, Then bad_request", () => {
    expect(parseVerdict({ requestId: "r1", outcome: "maybe" })).toEqual({
      ok: false,
      code: ErrorCode.BadRequest,
    });
    expect(parseVerdict({ outcome: "accepted" })).toEqual({ ok: false, code: ErrorCode.BadRequest });
    expect(parseCancel({})).toEqual({ ok: false, code: ErrorCode.BadRequest });
    expect(parseCancel({ requestId: "r1" })).toEqual({ ok: true, value: { requestId: "r1" } });
  });
});

describe("server lines", () => {
  it("Given a result, an error and an event, When encoded, Then each is one JSON line", () => {
    expect(okLine(2, { a: 1 })).toBe('{"id":2,"ok":true,"result":{"a":1}}\n');
    expect(errorLine(2, ErrorCode.NoRequest)).toBe('{"id":2,"ok":false,"error":{"code":"no_request"}}\n');
    expect(eventLine({ type: EventType.Denied, requestId: "r" })).toBe(
      '{"event":{"type":"denied","requestId":"r"}}\n',
    );
  });
});
