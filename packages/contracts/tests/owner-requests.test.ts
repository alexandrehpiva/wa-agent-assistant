import { describe, expect, it } from "vitest";
import {
  chatSendInputSchema,
  decodePushTarget,
  encodePushTarget,
  notifyInputSchema,
  OWNER_REQUEST_RPC,
  OWNER_REQUEST_RPC_INPUT_SCHEMAS,
  ownerRequestDecideInputSchema,
  ownerRequestDetailSchema,
} from "../src/index.js";

const detail = {
  key: "group_send:g1a2b3c4",
  kind: "group_send",
  state: "open",
  expiresAt: 1_800_000_000_000,
  title: "Confirm sending to the group Team",
  origin: "The assistant",
  destination: "Team",
  content: { text: "Hello everyone", untrusted: true },
  ifApprove: "It is sent to the group now.",
  ifDeny: "Nothing is sent.",
  unknown: null,
  warnings: [],
  tainted: false,
  actions: { approve: true, deny: true, code: false, adjust: true, answerOn: null },
};

describe("the owner request detail contract", () => {
  it("Given a detail without options and attachments, When parsed, Then both default to empty lists", () => {
    const parsed = ownerRequestDetailSchema.parse(detail);

    expect(parsed.options).toEqual([]);
    expect(parsed.attachments).toEqual([]);
  });

  it("Given a decision, When the code is not six digits or a field is unknown, Then it is refused", () => {
    const ok = { key: "approval:a1", decision: "approve", code: "123456" };

    expect(ownerRequestDecideInputSchema.safeParse(ok).success).toBe(true);
    expect(ownerRequestDecideInputSchema.safeParse({ ...ok, code: "12345" }).success).toBe(false);
    expect(ownerRequestDecideInputSchema.safeParse({ ...ok, decision: "maybe" }).success).toBe(false);
    expect(ownerRequestDecideInputSchema.safeParse({ ...ok, extra: 1 }).success).toBe(false);
  });

  it("Given every method of the module, When listed, Then each has an input schema", () => {
    for (const method of Object.values(OWNER_REQUEST_RPC)) {
      expect(OWNER_REQUEST_RPC_INPUT_SCHEMAS[method]).toBeDefined();
    }
  });

  it("Given a chat message that adjusts a request, When parsed, Then the key is kept and a bad key is refused", () => {
    const base = { clientId: "c1", text: "change it" };

    expect(chatSendInputSchema.parse({ ...base, ownerRequestKey: "approval:a1" }).ownerRequestKey).toBe(
      "approval:a1",
    );
    expect(chatSendInputSchema.safeParse({ ...base, ownerRequestKey: "has space" }).success).toBe(false);
  });

  it("Given a notification with a detail text, When parsed, Then it is kept and a too long one is refused", () => {
    expect(notifyInputSchema.parse({ text: "Look", detail: "Everything about it" }).detail).toBe(
      "Everything about it",
    );
    expect(notifyInputSchema.safeParse({ text: "Look", detail: "x".repeat(4001) }).success).toBe(false);
  });

  it("Given the notification target, When encoded and decoded, Then ids with colons survive", () => {
    const target = { kind: "notification", notificationId: "approval:a1:b" } as const;

    expect(decodePushTarget(encodePushTarget(target))).toEqual(target);
  });
});
