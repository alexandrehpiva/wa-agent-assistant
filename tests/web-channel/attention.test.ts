import { describe, expect, it } from "vitest";
import { WaError } from "../../src/core/types.js";
import { flagAttentionInput } from "../../src/web-channel/descriptor.js";
import { assemble } from "./helpers.js";

const reply = (turnId: string | null, text = "Here is the answer.") =>
  ({ kind: "text", text, replyTo: null, turnId, purpose: "reply" }) as const;

describe("the assistant declares that an answer needs the owner's attention (wa_chat_flag_attention)", () => {
  it("Given a turn that flagged attention, When its answer is delivered, Then the stored message carries the reason", async () => {
    const a = assemble();
    a.turns.webRuns.set("run1", "turn-1");

    a.service.flagAttention("run1", { reason: "Only you can decide" });
    const receipt = await a.adapter.deliver(reply("turn-1"));

    const stored = a.store.channelMessages.get("web", receipt.messageId ?? "");
    expect(stored?.attention).toEqual({ reason: "Only you can decide" });
  });

  it("Given a turn that never flagged, When its answer is delivered, Then the message carries no attention", async () => {
    const a = assemble();
    a.turns.webRuns.set("run1", "turn-1");

    const receipt = await a.adapter.deliver(reply("turn-1"));

    expect(a.store.channelMessages.get("web", receipt.messageId ?? "")?.attention).toBeUndefined();
  });

  it("Given a flag in one turn, When another turn answers, Then only the flagged turn carries it", async () => {
    const a = assemble();
    a.turns.webRuns.set("run1", "turn-1");
    a.service.flagAttention("run1", { reason: "Deadline today" });

    const other = await a.adapter.deliver(reply("turn-2"));
    const outside = await a.adapter.deliver(reply(null));

    expect(a.store.channelMessages.get("web", other.messageId ?? "")?.attention).toBeUndefined();
    expect(a.store.channelMessages.get("web", outside.messageId ?? "")?.attention).toBeUndefined();
  });

  it("Given a text already delivered before the flag, When the turn then flags, Then the earlier text stays unmarked and the next one is marked", async () => {
    const a = assemble();
    a.turns.webRuns.set("run1", "turn-1");
    const before = await a.adapter.deliver(reply("turn-1", "Looking into it."));

    a.service.flagAttention("run1", { reason: "Blocked waiting for you" });
    const after = await a.adapter.deliver(reply("turn-1", "I need your pick."));

    expect(a.store.channelMessages.get("web", before.messageId ?? "")?.attention).toBeUndefined();
    expect(a.store.channelMessages.get("web", after.messageId ?? "")?.attention).toEqual({
      reason: "Blocked waiting for you",
    });
  });

  it("Given a flagged turn, When it asks for an approval, Then the card message is not marked (the card already notifies)", async () => {
    const a = assemble();
    a.turns.webRuns.set("run1", "turn-1");
    a.service.flagAttention("run1", { reason: "Needs your yes" });

    const receipt = await a.adapter.deliver({
      kind: "card",
      turnId: "turn-1",
      card: {
        kind: "approval",
        approvalId: "ap-1",
        summary: "Send the draft",
        destination: null,
        expiresAt: 2_000_000_000_000,
        state: "pending",
        via: null,
      },
    });

    expect(a.store.channelMessages.get("web", receipt.messageId ?? "")?.attention).toBeUndefined();
  });

  it("Given a run that is not a turn of the chat, When it flags, Then it is refused", () => {
    const a = assemble();

    expect(() => a.service.flagAttention("whatsapp-run", { reason: "x" })).toThrow(WaError);
    expect(() => a.service.flagAttention(null, { reason: "x" })).toThrow(WaError);
  });

  it("Given the tool input, When the reason is empty or too long, Then it is refused", () => {
    expect(flagAttentionInput.safeParse({ reason: "  " }).success).toBe(false);
    expect(flagAttentionInput.safeParse({ reason: "x".repeat(121) }).success).toBe(false);
    expect(flagAttentionInput.safeParse({ reason: "Deadline today" }).success).toBe(true);
  });
});
