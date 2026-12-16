import { describe, expect, it } from "vitest";
import type { ApprovalCardEvent } from "../../../src/core/agent-ports.js";
import { ALICE_JID, askFor, flush, makeHarness } from "./harness.js";

const SEND = "mcp__wa__wa_send_text";
const sendToAlice = { chat: "Alice", text: "see you at 9" };

/** A harness where run-1 belongs to the chat conversation and a chat tab subscribed to the cards. */
function chatHarness(chatRun: (runId: string) => "web" | null = (id) => (id === "run-1" ? "web" : null)) {
  const h = makeHarness({ chatOf: chatRun });
  const events: ApprovalCardEvent[] = [];
  const stop = h.service.observeCards((e) => events.push(e));
  return { h, events, stop };
}

describe("Approval of a chat run", () => {
  describe("Given a run of the chat conversation with a subscriber", () => {
    it("when it asks, then the card goes to the chat and nothing goes to WhatsApp", async () => {
      const { h, events } = chatHarness();
      askFor(h, SEND, sendToAlice);
      await flush();
      expect(h.sender.sent).toHaveLength(0);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        phase: "requested",
        runId: "run-1",
        conversationId: "web",
        destination: expect.stringContaining("Alice"),
      });
      expect(h.service.listPending()).toHaveLength(1);
    });

    it("when the turn is clean, then the card carries no warning", async () => {
      const { h, events } = chatHarness();
      askFor(h, SEND, sendToAlice);
      await flush();
      expect(events[0]).toMatchObject({
        phase: "requested",
        thirdPartyContext: false,
        delegatedSession: false,
        strictRoute: false,
      });
    });

    it("when the turn read third-party text, then the card says so and the button still decides it (it stands for the quote)", async () => {
      const { h, events } = chatHarness((id) => (id === "run-t" ? "web" : null));
      h.runs.start("run-t", true);
      const decision = askFor(h, SEND, sendToAlice, "tu-1", "run-t");
      await flush();
      expect(events[0]).toMatchObject({
        phase: "requested",
        thirdPartyContext: true,
        delegatedSession: false,
        strictRoute: true,
      });
      const approvalId = h.service.listPending()[0]?.id as string;
      // The same request typed as words on WhatsApp is refused without the quote of its message.
      await h.service.sendCardToWhatsApp(approvalId);
      expect(
        h.service.matchOwnerReply({
          text: "1",
          messageId: "R0",
          timestamp: (h.sender.sent.at(-1)?.timestamp ?? 0) + 1000,
        }),
      ).toMatchObject({
        matched: true,
        outcome: "needs_quote",
      });
      // The button is bound to this exact card, which is what the quote proves on WhatsApp.
      expect(h.service.decideByButton({ approvalId, approve: true })).toEqual({
        outcome: "decided",
        state: "approved",
      });
      await expect(decision).resolves.toMatchObject({ behavior: "allow" });
    });

    it("when the request comes from a delegated session, then the card says so and asks for the strict route", async () => {
      const { h, events } = chatHarness();
      h.runs.see("run-1", "tu-d", SEND, sendToAlice);
      void h.service.request({
        runId: "run-1",
        toolUseId: "tu-d",
        toolName: SEND,
        input: sendToAlice,
        context: { delegatedSessionId: "sess-1" },
      });
      await flush();
      expect(events[0]).toMatchObject({
        phase: "requested",
        thirdPartyContext: false,
        delegatedSession: true,
        strictRoute: true,
      });
    });

    it("when the request is above the level a bare reply can decide, then the button still decides it as the quote would", async () => {
      const h = makeHarness({ chatOf: () => "web", plainReplyMaxTier: "T1" });
      h.service.observeCards(() => undefined);
      const decision = askFor(h, SEND, sendToAlice);
      await flush();
      const approvalId = h.service.listPending()[0]?.id as string;
      await h.service.sendCardToWhatsApp(approvalId);
      expect(
        h.service.matchOwnerReply({
          text: "1",
          messageId: "R0",
          timestamp: (h.sender.sent.at(-1)?.timestamp ?? 0) + 1000,
        }),
      ).toMatchObject({
        matched: true,
        outcome: "needs_quote",
      });
      expect(h.service.decideByButton({ approvalId, approve: true })).toMatchObject({ outcome: "decided" });
      await expect(decision).resolves.toMatchObject({ behavior: "allow" });
    });

    it("when the owner presses Approve, then the call is allowed once and the card resolves via web", async () => {
      const { h, events } = chatHarness();
      const decision = askFor(h, SEND, sendToAlice);
      await flush();
      const approvalId = h.service.listPending()[0]?.id as string;
      expect(h.service.decideByButton({ approvalId, approve: true })).toEqual({
        outcome: "decided",
        state: "approved",
      });
      await expect(decision).resolves.toEqual({
        behavior: "allow",
        updatedInput: { ...sendToAlice, chat: ALICE_JID },
      });
      expect(events.at(-1)).toMatchObject({ phase: "resolved", state: "approved", via: "web" });
      expect(h.audit.some((e) => e.kind === "approved" && e.route === "button")).toBe(true);
    });

    it("when the owner presses Reject, then the call is denied", async () => {
      const { h, events } = chatHarness();
      const decision = askFor(h, SEND, sendToAlice);
      await flush();
      const approvalId = h.service.listPending()[0]?.id as string;
      expect(h.service.decideByButton({ approvalId, approve: false })).toEqual({
        outcome: "decided",
        state: "rejected",
      });
      await expect(decision).resolves.toMatchObject({ behavior: "deny" });
      expect(events.at(-1)).toMatchObject({ state: "rejected", via: "web" });
    });

    it("when a second decision comes, then it is already_resolved with the first state", async () => {
      const { h } = chatHarness();
      askFor(h, SEND, sendToAlice);
      await flush();
      const approvalId = h.service.listPending()[0]?.id as string;
      h.service.decideByButton({ approvalId, approve: true });
      expect(h.service.decideByButton({ approvalId, approve: false })).toEqual({
        outcome: "already_resolved",
        state: "approved",
      });
    });

    it("when the id is unknown, or belongs to a WhatsApp approval, then it is not_found", async () => {
      const { h } = chatHarness();
      expect(h.service.decideByButton({ approvalId: "appr_nope", approve: true })).toEqual({
        outcome: "not_found",
      });
      h.runs.start("run-wa");
      askFor(h, SEND, sendToAlice, "tu-9", "run-wa");
      await flush();
      const waId = h.service.listPending()[0]?.id as string;
      expect(h.service.decideByButton({ approvalId: waId, approve: true })).toEqual({ outcome: "not_found" });
    });

    it("when the deadline passes, then the card resolves as expired and the button is already_resolved", async () => {
      const h = makeHarness({ chatOf: () => "web", ttlMs: 60_000 });
      const events: ApprovalCardEvent[] = [];
      h.service.observeCards((e) => events.push(e));
      const decision = askFor(h, SEND, sendToAlice);
      await flush();
      const approvalId = h.service.listPending()[0]?.id as string;
      h.clock.advance(61_000);
      await expect(decision).resolves.toMatchObject({ behavior: "deny" });
      expect(events.at(-1)).toMatchObject({ phase: "resolved", state: "expired", via: null });
      expect(h.service.decideByButton({ approvalId, approve: true })).toEqual({
        outcome: "already_resolved",
        state: "expired",
      });
    });

    it("when the run ends first, then the button is refused and the card expires", async () => {
      const { h, events } = chatHarness();
      askFor(h, SEND, sendToAlice);
      await flush();
      const approvalId = h.service.listPending()[0]?.id as string;
      h.runs.end("run-1");
      expect(h.service.decideByButton({ approvalId, approve: true })).toEqual({
        outcome: "already_resolved",
        state: "expired",
      });
      expect(events.at(-1)).toMatchObject({ phase: "resolved", state: "expired" });
    });

    it("when sendCardToWhatsApp runs, then the same card with the same code goes out and a typed reply decides", async () => {
      const { h, events } = chatHarness();
      const decision = askFor(h, SEND, sendToAlice);
      await flush();
      const approvalId = h.service.listPending()[0]?.id as string;
      await expect(h.service.sendCardToWhatsApp(approvalId)).resolves.toBe(true);
      expect(h.sender.sent).toHaveLength(1);
      expect(h.sender.sent[0]?.text).toContain("A7K2");
      expect(h.sender.sent[0]?.purpose).toBe("approval_request");
      // Sending twice does nothing.
      await expect(h.service.sendCardToWhatsApp(approvalId)).resolves.toBe(false);
      const at = (h.sender.sent[0]?.timestamp ?? 0) + 1000;
      expect(h.service.matchReply({ text: "yes A7K2", messageId: "R1", timestamp: at })).toEqual({
        matched: true,
        outcome: "approved",
      });
      await expect(decision).resolves.toMatchObject({ behavior: "allow" });
      expect(events.at(-1)).toMatchObject({ state: "approved", via: "whatsapp" });
      // First answer wins: the button now sees it resolved.
      expect(h.service.decideByButton({ approvalId, approve: false })).toEqual({
        outcome: "already_resolved",
        state: "approved",
      });
    });

    it("when the button decides after the card went to WhatsApp, then a late typed code is already_used", async () => {
      const { h } = chatHarness();
      askFor(h, SEND, sendToAlice);
      await flush();
      const approvalId = h.service.listPending()[0]?.id as string;
      await h.service.sendCardToWhatsApp(approvalId);
      h.service.decideByButton({ approvalId, approve: true });
      const at = (h.sender.sent[0]?.timestamp ?? 0) + 1000;
      expect(h.service.matchReply({ text: "yes A7K2", messageId: "R2", timestamp: at })).toEqual({
        matched: true,
        outcome: "already_used",
      });
    });

    it("when sendCardToWhatsApp is asked for a decided or unknown approval, then it sends nothing", async () => {
      const { h } = chatHarness();
      askFor(h, SEND, sendToAlice);
      await flush();
      const approvalId = h.service.listPending()[0]?.id as string;
      h.service.decideByButton({ approvalId, approve: true });
      await expect(h.service.sendCardToWhatsApp(approvalId)).resolves.toBe(false);
      await expect(h.service.sendCardToWhatsApp("appr_nope")).resolves.toBe(false);
      expect(h.sender.sent).toHaveLength(0);
    });

    it("when five wrong typed codes arrive for a chat card, then the assistant pauses as it does today", async () => {
      const { h } = chatHarness();
      askFor(h, SEND, sendToAlice);
      await flush();
      const approvalId = h.service.listPending()[0]?.id as string;
      await h.service.sendCardToWhatsApp(approvalId);
      const at = (h.sender.sent[0]?.timestamp ?? 0) + 1000;
      for (let i = 0; i < 5; i++)
        h.service.matchReply({ text: "yes ZZZZ", messageId: `W${i}`, timestamp: at });
      expect(h.paused).toHaveLength(1);
    });
  });

  describe("Given no subscriber, or a run that is not from the chat", () => {
    it("when a chat run asks and nobody is subscribed, then the card goes to WhatsApp as usual", async () => {
      const h = makeHarness({ chatOf: () => "web" });
      askFor(h, SEND, sendToAlice);
      await flush();
      expect(h.sender.sent).toHaveLength(1);
    });

    it("when the subscriber leaves, then a new request goes to WhatsApp", async () => {
      const { h, stop } = chatHarness();
      stop();
      askFor(h, SEND, sendToAlice);
      await flush();
      expect(h.sender.sent).toHaveLength(1);
    });

    it("when a WhatsApp run asks with a subscriber present, then it goes to WhatsApp and emits no card", async () => {
      const { h, events } = chatHarness(() => null);
      askFor(h, SEND, sendToAlice);
      await flush();
      expect(h.sender.sent).toHaveLength(1);
      expect(events).toHaveLength(0);
    });
  });
});
