import { describe, expect, it } from "vitest";
import {
  isStrongAlert,
  NOTIFY_LIMITS,
  notificationsQuerySchema,
  notifyInputSchema,
  notifyReceiptSchema,
  OWNER_REQUEST_KINDS,
  ownerRequestOpenSchema,
  ownerRequestSettleSchema,
  panelChangeSchema,
  panelNotificationSchema,
  STRONG_ALERT_WINDOW_MS,
} from "../src/index.js";

describe("the direct notification contract", () => {
  it("Given only a text, When parsed, Then it is valid and the title and the message stay absent", () => {
    const parsed = notifyInputSchema.parse({ text: "  The contract expires today  " });

    expect(parsed).toEqual({ text: "The contract expires today" });
  });

  it("Given a title, a text and a message id, When parsed, Then all three are kept", () => {
    const parsed = notifyInputSchema.parse({ title: "Deadline", text: "Reply today", messageId: "m1" });

    expect(parsed).toEqual({ title: "Deadline", text: "Reply today", messageId: "m1" });
  });

  it("Given an empty or too long text or title, or a field the contract does not know, When parsed, Then it is refused", () => {
    expect(notifyInputSchema.safeParse({ text: "   " }).success).toBe(false);
    expect(notifyInputSchema.safeParse({ text: "x".repeat(NOTIFY_LIMITS.text + 1) }).success).toBe(false);
    expect(
      notifyInputSchema.safeParse({ text: "ok", title: "x".repeat(NOTIFY_LIMITS.title + 1) }).success,
    ).toBe(false);
    expect(notifyInputSchema.safeParse({ text: "ok", extra: 1 }).success).toBe(false);
  });

  it("Given a notification with and without a message, When parsed, Then both are valid and a newer field is dropped", () => {
    const avulsa = panelNotificationSchema.parse({
      id: "n1",
      text: "Look",
      messageId: null,
      at: 5,
      newer: 1,
    });
    const linked = panelNotificationSchema.parse({
      id: "n2",
      title: "T",
      text: "Look",
      messageId: "m1",
      at: 6,
    });

    expect(avulsa).toEqual({ id: "n1", text: "Look", messageId: null, at: 5 });
    expect(linked.messageId).toBe("m1");
  });

  it("Given the receipt of the tool, When parsed, Then it holds the id, the time and whether it repeated one", () => {
    expect(notifyReceiptSchema.parse({ notification: { id: "n1", at: 5 }, duplicate: true }).duplicate).toBe(
      true,
    );
  });

  it("Given a notification notice on the stream, When parsed, Then it carries only the id", () => {
    expect(panelChangeSchema.safeParse({ type: "notification", notificationId: "n1" }).success).toBe(true);
    expect(panelChangeSchema.safeParse({ type: "notification" }).success).toBe(false);
  });

  it("Given the list query, When the limit is out of range, Then it is refused", () => {
    expect(notificationsQuerySchema.safeParse({ limit: "5" }).success).toBe(true);
    expect(notificationsQuerySchema.safeParse({ limit: NOTIFY_LIMITS.listMax + 1 }).success).toBe(false);
  });
});

describe("the urgent owner request contract", () => {
  const open = { key: "approval:a1", kind: "approval", text: "Send a file to a group", expiresAt: 9_000 };

  it("Given a key, a kind, a line and a deadline, When parsed, Then it is valid", () => {
    expect(ownerRequestOpenSchema.parse(open)).toEqual(open);
    for (const kind of OWNER_REQUEST_KINDS) {
      expect(ownerRequestOpenSchema.safeParse({ ...open, kind }).success).toBe(true);
    }
  });

  it("Given a kind outside the list, a key with odd characters, no deadline or an extra field, When parsed, Then it is refused", () => {
    expect(ownerRequestOpenSchema.safeParse({ ...open, kind: "other" }).success).toBe(false);
    expect(ownerRequestOpenSchema.safeParse({ ...open, key: "has space" }).success).toBe(false);
    expect(ownerRequestOpenSchema.safeParse({ ...open, expiresAt: undefined }).success).toBe(false);
    expect(ownerRequestOpenSchema.safeParse({ ...open, extra: 1 }).success).toBe(false);
  });

  it("Given how a request ended, When parsed, Then only answered, expired and cancelled are accepted", () => {
    expect(ownerRequestSettleSchema.safeParse({ key: "k", state: "answered" }).success).toBe(true);
    expect(ownerRequestSettleSchema.safeParse({ key: "k", state: "open" }).success).toBe(false);
  });

  it("Given a notification that stands for a request, When parsed, Then the request is kept", () => {
    const parsed = panelNotificationSchema.parse({
      id: "req:approval:a1",
      text: "Send a file to a group",
      messageId: null,
      at: 5,
      request: { key: "approval:a1", kind: "approval", expiresAt: 9_000, state: "open", settledAt: null },
    });
    expect(parsed.request?.state).toBe("open");
  });
});

describe("the strong alert rule of an owner request", () => {
  const now = 1_000_000;

  it("Given a decision of sending, approving or a code, When it has a day left, Then it is still strong", () => {
    for (const kind of ["approval", "group_send", "code"] as const) {
      expect(isStrongAlert(kind, now + 24 * 3_600_000, now)).toBe(true);
    }
  });

  it("Given a request of the chat itself (no kind), Then it is strong", () => {
    expect(isStrongAlert(undefined, now + 24 * 3_600_000, now)).toBe(true);
  });

  it("Given a session question or a card, When it has hours left, Then it is not strong", () => {
    expect(isStrongAlert("question", now + 24 * 3_600_000, now)).toBe(false);
    expect(isStrongAlert("card", now + STRONG_ALERT_WINDOW_MS + 1, now)).toBe(false);
  });

  it("Given a session question or a card, When it has the window or less left, Then it is strong", () => {
    expect(isStrongAlert("question", now + STRONG_ALERT_WINDOW_MS, now)).toBe(true);
    expect(isStrongAlert("card", now + 5 * 60_000, now)).toBe(true);
    expect(isStrongAlert("card", now - 1, now)).toBe(true);
  });
});
