/** Web Push contract: what an endpoint may be, how a notification target survives the trip through an address. */
import { describe, expect, it } from "vitest";
import {
  decodePushTarget,
  encodePushTarget,
  isPushEndpoint,
  type PushTarget,
  pushOpenUrl,
  pushPayloadSchema,
  pushSubscriptionBodySchema,
} from "../src/index.js";

describe("push endpoint", () => {
  it.each([
    "https://fcm.googleapis.com/fcm/send/abc",
    "https://updates.push.services.mozilla.com/wpush/v2/abc",
    "https://web.push.apple.com/abc",
  ])("Given %s, Then it is accepted", (endpoint) => {
    expect(isPushEndpoint(endpoint)).toBe(true);
  });

  it.each([
    "http://fcm.googleapis.com/x",
    "https://127.0.0.1/x",
    "https://10.0.0.5/x",
    "https://[::1]/x",
    "https://localhost/x",
    "https://printer.local/x",
    "https://u:p@push.example.com/x",
    "https://push.example.com:8443/x",
    "ftp://push.example.com/x",
    "not a url",
    "",
  ])("Given %s, Then it is refused", (endpoint) => {
    expect(isPushEndpoint(endpoint)).toBe(false);
  });

  it("Given a body with extra keys, Then it is refused", () => {
    const body = {
      endpoint: "https://push.example.com/x",
      keys: { p256dh: "BP-0123456789abcdef", auth: "0123456789ab" },
    };
    expect(pushSubscriptionBodySchema.safeParse(body).success).toBe(true);
    expect(pushSubscriptionBodySchema.safeParse({ ...body, userAgent: "x" }).success).toBe(false);
  });
});

describe("push target in an address", () => {
  const targets: PushTarget[] = [
    { kind: "chat", messageId: null },
    { kind: "chat", messageId: "msg-1" },
    { kind: "chat", messageId: "a:b/c d" },
    { kind: "pending", eventId: "ev-1", subjectId: "sub-1" },
    { kind: "pending", eventId: "ev:1", subjectId: null },
  ];

  it.each(targets)("Given %j, When encoded and read back, Then it is the same", (target) => {
    expect(decodePushTarget(encodePushTarget(target))).toEqual(target);
    const url = new URL(pushOpenUrl(target, "msg:1"), "https://panel.example");
    expect(decodePushTarget(url.searchParams.get("push"))).toEqual(target);
    expect(url.searchParams.get("n")).toBe("msg:1");
  });

  it.each([
    null,
    undefined,
    "",
    "chat:a:b",
    "pending",
    "pending:x",
    "pending::s",
    "other:x",
    "x".repeat(600),
    "chat:%E0%A4%A",
  ])("Given %j, Then it is no target", (value) => {
    expect(decodePushTarget(value)).toBeNull();
  });
});

describe("push payload", () => {
  it("Given a payload, Then unknown keys and long texts are refused", () => {
    const payload = { v: 1, id: "msg:1", kind: "message", title: "t", body: "b", url: "/?push=chat" };
    expect(pushPayloadSchema.safeParse(payload).success).toBe(true);
    expect(pushPayloadSchema.safeParse({ ...payload, extra: 1 }).success).toBe(false);
    expect(pushPayloadSchema.safeParse({ ...payload, body: "x".repeat(201) }).success).toBe(false);
  });

  it("Given an urgent request and a settled one, Then both fit the payload and the new fields stay optional", () => {
    const base = {
      v: 1,
      id: "req:approval:a1",
      kind: "request",
      title: "t",
      body: "b",
      url: "/?push=chat",
    };
    expect(pushPayloadSchema.safeParse({ ...base, urgent: true, expiresAt: 9_000 }).success).toBe(true);
    expect(pushPayloadSchema.safeParse({ ...base, settled: true }).success).toBe(true);
    expect(pushPayloadSchema.safeParse({ ...base, urgent: "yes" }).success).toBe(false);
  });

  it("Given the JSON a browser makes with expirationTime null, Then it is accepted", () => {
    const body = {
      endpoint: "https://fcm.googleapis.com/fcm/send/abc",
      expirationTime: null,
      keys: { p256dh: "BP-0123456789abcdef", auth: "0123456789ab" },
    };
    expect(pushSubscriptionBodySchema.safeParse(body).success).toBe(true);
  });
});
