import { describe, expect, it } from "vitest";
import {
  NOTIFY_LIMITS,
  notificationsQuerySchema,
  notifyInputSchema,
  notifyReceiptSchema,
  panelChangeSchema,
  panelNotificationSchema,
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
