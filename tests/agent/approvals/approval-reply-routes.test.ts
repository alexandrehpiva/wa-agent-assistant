/**
 * Quote, bare-reply and reaction routes of the `ApprovalService`, with the audit `route` field. Everything runs
 * with a fake clock and sender.
 */
import { describe, expect, it } from "vitest";
import {
  ApprovalReplyRoute,
  type OwnerReplyInput,
  type OwnerReplyMatch,
} from "../../../src/agent/approvals/index.js";
import { ALICE_JID, askFor, flush, type Harness, makeHarness, SELF_JID } from "./harness.js";

const SEND = "mcp__wa__wa_send_text";
const sendToAlice = { chat: "Alice", text: "CANARY-TEXT see you at 9" };
const sendToBob = { chat: "Alice", text: "CANARY-TEXT second one" };

function msgIdOf(h: Harness, index: number): string {
  return h.sender.sent[index]?.messageId ?? "";
}
function owner(h: Harness, text: string, extra: Partial<OwnerReplyInput> = {}): OwnerReplyMatch {
  return h.service.matchOwnerReply({
    text,
    messageId: `R-${Math.random().toString(16).slice(2)}`,
    timestamp: (h.sender.sent.at(-1)?.timestamp ?? 0) + 1000,
    ...extra,
  });
}
async function pendingTwo(h: Harness) {
  const a = askFor(h, SEND, sendToAlice, "tu-1");
  await flush();
  const b = askFor(h, SEND, sendToBob, "tu-2");
  await flush();
  return { a, b };
}
function decided(h: Harness) {
  return h.audit.filter((e) => e.kind === "approved" || e.kind === "denied");
}

describe("ApprovalService owner reply routes", () => {
  describe("Given a pending request and its own request message id", () => {
    it("when the owner quotes it with `yes`, then it is approved with route quote and the message id is recorded", async () => {
      const h = makeHarness();
      const decision = askFor(h, SEND, sendToAlice);
      await flush();
      const out = owner(h, "1", { quotedMessageId: msgIdOf(h, 0), messageId: "R-Q1" });
      expect(out).toEqual({ matched: true, outcome: "approved" });
      await expect(decision).resolves.toMatchObject({ behavior: "allow" });
      expect(decided(h)[0]).toMatchObject({
        kind: "approved",
        route: ApprovalReplyRoute.Quote,
        decidedByMessageId: "R-Q1",
      });
    });

    it("when the owner quotes it with the digit 1 or 2, then it is decided (words go to the card interpreter)", async () => {
      const yes = makeHarness();
      const d1 = askFor(yes, SEND, sendToAlice);
      await flush();
      expect(owner(yes, " 1 ", { quotedMessageId: msgIdOf(yes, 0) })).toMatchObject({
        outcome: "approved",
      });
      await expect(d1).resolves.toMatchObject({ behavior: "allow" });

      const no = makeHarness();
      const d2 = askFor(no, SEND, sendToAlice);
      await flush();
      expect(owner(no, "2.", { quotedMessageId: msgIdOf(no, 0) })).toMatchObject({ outcome: "denied" });
      await expect(d2).resolves.toMatchObject({ behavior: "deny" });
      expect(decided(no)[0]?.route).toBe(ApprovalReplyRoute.Quote);
    });

    it("when the quoted reply is `yes, but no`, then nothing is decided, one unread notice and no lockout count", async () => {
      const h = makeHarness({ wrongCodeLimit: 2 });
      askFor(h, SEND, sendToAlice);
      await flush();
      for (let i = 0; i < 5; i++) {
        expect(owner(h, "maybe tomorrow", { quotedMessageId: msgIdOf(h, 0) })).toEqual({
          matched: true,
          outcome: "unread",
        });
      }
      expect(h.service.listPending()).toHaveLength(1);
      expect(h.paused).toEqual([]);
      expect(h.audit.some((e) => e.kind === "wrong_code")).toBe(false);
    });

    it("when the quoted reply is free text, then the request stays pending with an unread notice", async () => {
      const h = makeHarness();
      askFor(h, SEND, sendToAlice);
      await flush();
      expect(owner(h, "maybe only for Carol", { quotedMessageId: msgIdOf(h, 0) })).toEqual({
        matched: true,
        outcome: "unread",
      });
      expect(owner(h, "could be tomorrow", { quotedMessageId: msgIdOf(h, 0) })).toEqual({
        matched: true,
        outcome: "unread",
      });
      expect(h.service.listPending()).toHaveLength(1);
    });

    it("when the quoted id is not a request message, then it is an ordinary message", async () => {
      const h = makeHarness();
      askFor(h, SEND, sendToAlice);
      await flush();
      expect(owner(h, "1", { quotedMessageId: "3EB0SOMETHINGELSE" })).toEqual({ matched: false });
      expect(h.service.listPending()).toHaveLength(1);
    });

    it("when the reply is forwarded or is an echo of our own message, then the quote route does not apply", async () => {
      const h = makeHarness();
      askFor(h, SEND, sendToAlice);
      await flush();
      expect(owner(h, "1", { quotedMessageId: msgIdOf(h, 0), forwarded: true })).toEqual({
        matched: false,
      });
      expect(owner(h, "1", { quotedMessageId: msgIdOf(h, 0), messageId: msgIdOf(h, 0) })).toEqual({
        matched: false,
      });
      expect(h.service.listPending()).toHaveLength(1);
    });

    it("when the quoting reply is older than the request message, then it is ignored and not counted as a wrong code", async () => {
      const h = makeHarness({ wrongCodeLimit: 1 });
      askFor(h, SEND, sendToAlice);
      await flush();
      const sentAt = h.sender.sent[0]?.timestamp ?? 0;
      expect(owner(h, "1", { quotedMessageId: msgIdOf(h, 0), timestamp: sentAt - 60_000 })).toEqual({
        matched: false,
      });
      expect(h.paused).toEqual([]);
      expect(h.service.listPending()).toHaveLength(1);
    });
  });

  describe("Given two pending requests A and B", () => {
    it("when the owner quotes B with `yes`, then B is approved and A stays pending", async () => {
      const h = makeHarness();
      const { b } = await pendingTwo(h);
      expect(owner(h, "1", { quotedMessageId: msgIdOf(h, 1) })).toEqual({
        matched: true,
        outcome: "approved",
      });
      await expect(b).resolves.toMatchObject({ behavior: "allow" });
      expect(h.service.listPending().map((p) => p.toolUseId)).toEqual(["tu-1"]);
    });

    it("when the owner types the code of A while quoting B, then nothing is decided, one notice and no lockout count", async () => {
      const h = makeHarness({ wrongCodeLimit: 1 });
      await pendingTwo(h);
      expect(owner(h, "yes A7K2", { quotedMessageId: msgIdOf(h, 1) })).toEqual({
        matched: true,
        outcome: "code_mismatch",
      });
      expect(h.service.listPending()).toHaveLength(2);
      expect(h.paused).toEqual([]);
    });

    it("when the owner types the code of B while quoting B, then the typed route decides it", async () => {
      const h = makeHarness();
      const { b } = await pendingTwo(h);
      expect(owner(h, "yes B3K9", { quotedMessageId: msgIdOf(h, 1) })).toEqual({
        matched: true,
        outcome: "approved",
      });
      await expect(b).resolves.toMatchObject({ behavior: "allow" });
      expect(decided(h)[0]?.route).toBe(ApprovalReplyRoute.Typed);
    });

    it("when the owner sends a bare `yes`, then it is ambiguous with both labels and nothing is approved", async () => {
      const h = makeHarness();
      await pendingTwo(h);
      const out = owner(h, "1");
      expect(out).toMatchObject({ matched: true, outcome: "ambiguous" });
      expect(out.matched && out.outcome === "ambiguous" ? out.labels : []).toHaveLength(2);
      expect(h.service.listPending()).toHaveLength(2);
      expect(decided(h)).toEqual([]);
    });
  });

  describe("Given a single pending request and the bare route", () => {
    it("when the owner sends `yes`, then it is approved with route bare", async () => {
      const h = makeHarness();
      const decision = askFor(h, SEND, sendToAlice);
      await flush();
      expect(owner(h, "1")).toEqual({ matched: true, outcome: "approved" });
      await expect(decision).resolves.toMatchObject({ behavior: "allow" });
      expect(decided(h)[0]?.route).toBe(ApprovalReplyRoute.Bare);
    });

    it("when the owner sends `cancela`, then it is denied with route bare", async () => {
      const h = makeHarness();
      const decision = askFor(h, SEND, sendToAlice);
      await flush();
      expect(owner(h, "2")).toEqual({ matched: true, outcome: "denied" });
      await expect(decision).resolves.toMatchObject({ behavior: "deny" });
      expect(decided(h)[0]?.route).toBe(ApprovalReplyRoute.Bare);
    });

    it("when the owner sends free words, then nothing is decided here, the text goes on (to the card interpreter) and no wrong code is counted", async () => {
      const h = makeHarness({ wrongCodeLimit: 1 });
      askFor(h, SEND, sendToAlice);
      await flush();
      expect(owner(h, "maybe tomorrow")).toEqual({ matched: false });
      expect(owner(h, "yes")).toEqual({ matched: false });
      expect(h.paused).toEqual([]);
      expect(h.service.listPending()).toHaveLength(1);
    });

    it("when the text is ordinary conversation, then it does not match", async () => {
      const h = makeHarness();
      askFor(h, SEND, sendToAlice);
      await flush();
      expect(owner(h, "remind me to call Carol tomorrow at 9am")).toEqual({ matched: false });
      expect(owner(h, "A")).toEqual({ matched: false });
    });

    it("when one session question is also open, then the bare `yes` is ambiguous (the rule counts all items)", async () => {
      const h = makeHarness();
      askFor(h, SEND, sendToAlice);
      await flush();
      expect(owner(h, "1", { otherPendingItems: 1 })).toMatchObject({
        matched: true,
        outcome: "ambiguous",
      });
      expect(h.service.listPending()).toHaveLength(1);
    });

    it("when the request is above plainReplyMaxTier, then the bare reply needs a quote and the quote still decides", async () => {
      const h = makeHarness({ plainReplyMaxTier: "T1" });
      const decision = askFor(h, SEND, sendToAlice);
      await flush();
      expect(owner(h, "1")).toEqual({ matched: true, outcome: "needs_quote" });
      expect(h.service.listPending()).toHaveLength(1);
      expect(owner(h, "1", { quotedMessageId: msgIdOf(h, 0) })).toEqual({
        matched: true,
        outcome: "approved",
      });
      await expect(decision).resolves.toMatchObject({ behavior: "allow" });
    });

    it("when the typed code is used for a request above the tier limit, then it still decides", async () => {
      const h = makeHarness({ plainReplyMaxTier: "T0" });
      const decision = askFor(h, SEND, sendToAlice);
      await flush();
      expect(owner(h, "yes A7K2")).toEqual({ matched: true, outcome: "approved" });
      await expect(decision).resolves.toMatchObject({ behavior: "allow" });
      expect(decided(h)[0]?.route).toBe(ApprovalReplyRoute.Typed);
    });
  });

  describe("Given nothing pending", () => {
    it("when the owner sends a bare `yes`, then it is an ordinary message with no side effect", () => {
      const h = makeHarness();
      expect(owner(h, "1")).toEqual({ matched: false });
      expect(h.sender.sent).toHaveLength(0);
      expect(h.audit).toEqual([]);
    });
  });

  describe("Given a late reply to a finished request (the late-reply path)", () => {
    it("when a quoted `yes` arrives after the TTL, then no tool runs and the late-reply notifier is called", async () => {
      const calls: unknown[] = [];
      const h = makeHarness({ ttlMs: 600_000, lateReply: { notify: (i) => calls.push(i) } });
      const decision = askFor(h, SEND, sendToAlice);
      await flush();
      h.clock.advance(601_000);
      await expect(decision).resolves.toMatchObject({ behavior: "deny" });
      expect(owner(h, "1", { quotedMessageId: msgIdOf(h, 0), timestamp: h.clock.now() })).toEqual({
        matched: true,
        outcome: "expired",
      });
      expect(calls).toHaveLength(1);
      expect(decided(h)).toEqual([]);
    });

    it("when the run died (orphaned) and the owner sends a bare `yes`, then it is a late reply and nothing runs", async () => {
      const calls: unknown[] = [];
      const h = makeHarness({ lateReply: { notify: (i) => calls.push(i) } });
      askFor(h, SEND, sendToAlice);
      await flush();
      h.service.cancelRun("run-1", "run ended");
      expect(h.service.listPending()).toHaveLength(0);
      expect(owner(h, "1")).toEqual({ matched: true, outcome: "expired" });
      expect(calls).toHaveLength(1);
      expect(decided(h)).toEqual([]);
    });

    it("when a request was cancelled by the owner and a quoted `yes` comes, then it is a late reply", async () => {
      const calls: unknown[] = [];
      const h = makeHarness({ lateReply: { notify: (i) => calls.push(i) } });
      askFor(h, SEND, sendToAlice);
      await flush();
      h.service.cancelRun("run-1", "owner cancel");
      expect(owner(h, "1", { quotedMessageId: msgIdOf(h, 0) })).toEqual({
        matched: true,
        outcome: "expired",
      });
      expect(calls).toHaveLength(1);
    });
  });

  describe("Given a request from a tainted run (strict route)", () => {
    const askTainted = async (h: Harness) => {
      h.runs.start("run-t", true);
      const decision = askFor(h, SEND, sendToAlice, "tu-1", "run-t");
      await flush();
      return { decision };
    };
    it("when the owner sends a bare `yes`, then nothing is decided and the quote is asked for", async () => {
      const h = makeHarness();
      await askTainted(h);
      expect(owner(h, "1")).toEqual({ matched: true, outcome: "needs_quote" });
      expect(h.service.listPending()).toHaveLength(1);
    });
    it("when the owner quotes the card with `yes`, then it is approved", async () => {
      const h = makeHarness();
      const { decision } = await askTainted(h);
      expect(owner(h, "1", { quotedMessageId: msgIdOf(h, 0) })).toEqual({
        matched: true,
        outcome: "approved",
      });
      await expect(decision).resolves.toMatchObject({ behavior: "allow" });
    });
    it("when the owner reacts with a thumbs-up even with reactionApprove on, then it is ignored", async () => {
      const h = makeHarness({ reactionApprove: true });
      await askTainted(h);
      expect(
        h.service.decideByReaction({
          chatJid: SELF_JID,
          messageId: msgIdOf(h, 0),
          senderJid: SELF_JID,
          emoji: "👍",
        }),
      ).toEqual({ handled: false });
      expect(h.service.listPending()).toHaveLength(1);
    });
    it("when the run is clean, then a bare `yes` still works for a T2 request", async () => {
      const h = makeHarness();
      const decision = askFor(h, SEND, sendToAlice);
      await flush();
      expect(owner(h, "1")).toEqual({ matched: true, outcome: "approved" });
      await expect(decision).resolves.toMatchObject({ behavior: "allow" });
    });
  });

  describe("Given the reaction route", () => {
    const thumbsUp = (
      h: Harness,
      over: Partial<Record<"chatJid" | "messageId" | "senderJid" | "emoji", string>> = {},
    ) => ({
      chatJid: SELF_JID,
      messageId: msgIdOf(h, 0),
      senderJid: SELF_JID,
      emoji: "👍",
      ...over,
    });

    it("when reactionApprove is off (default), then a thumbs-up is ignored", async () => {
      const h = makeHarness();
      askFor(h, SEND, sendToAlice);
      await flush();
      expect(h.service.decideByReaction(thumbsUp(h))).toEqual({ handled: false });
      expect(h.service.listPending()).toHaveLength(1);
    });

    it("when reactionApprove is on and the owner reacts 👍 on the request message, then it is approved with route reaction", async () => {
      const h = makeHarness({ reactionApprove: true });
      const decision = askFor(h, SEND, sendToAlice);
      await flush();
      expect(h.service.decideByReaction(thumbsUp(h, { emoji: "👍🏽" }))).toEqual({
        handled: true,
        outcome: "approved",
      });
      await expect(decision).resolves.toMatchObject({ behavior: "allow" });
      expect(decided(h)[0]?.route).toBe(ApprovalReplyRoute.Reaction);
    });

    it("when the owner reacts 👎, then it is denied", async () => {
      const h = makeHarness({ reactionApprove: () => true });
      const decision = askFor(h, SEND, sendToAlice);
      await flush();
      expect(h.service.decideByReaction(thumbsUp(h, { emoji: "👎" }))).toEqual({
        handled: true,
        outcome: "denied",
      });
      await expect(decision).resolves.toMatchObject({ behavior: "deny" });
    });

    it("when the reaction comes from another sender, targets another message, is another emoji or was removed, then it is ignored", async () => {
      const h = makeHarness({ reactionApprove: true });
      askFor(h, SEND, sendToAlice);
      await flush();
      for (const over of [
        { senderJid: ALICE_JID },
        { chatJid: ALICE_JID },
        { messageId: "3EB0OTHER" },
        { emoji: "❤\uFE0F" },
        { emoji: "" },
      ]) {
        expect(h.service.decideByReaction(thumbsUp(h, over)), JSON.stringify(over)).toEqual({
          handled: false,
        });
      }
      expect(h.service.listPending()).toHaveLength(1);
    });

    it("when two requests are pending, then the reaction decides only the one it targets", async () => {
      const h = makeHarness({ reactionApprove: true });
      const { a } = await pendingTwo(h);
      expect(h.service.decideByReaction(thumbsUp(h))).toEqual({ handled: true, outcome: "approved" });
      await expect(a).resolves.toMatchObject({ behavior: "allow" });
      expect(h.service.listPending().map((p) => p.toolUseId)).toEqual(["tu-2"]);
    });

    it("when the thumbs-up comes after the request ended, then it is a late reply and nothing runs", async () => {
      const calls: unknown[] = [];
      const h = makeHarness({ reactionApprove: true, lateReply: { notify: (i) => calls.push(i) } });
      askFor(h, SEND, sendToAlice);
      await flush();
      h.service.cancelRun("run-1", "owner cancel");
      expect(h.service.decideByReaction(thumbsUp(h))).toEqual({ handled: true, outcome: "expired" });
      expect(calls).toHaveLength(1);
      expect(decided(h)).toEqual([]);
    });
  });

  describe("Given the canary text of the approval", () => {
    it("when replies decide or fail across every route, then neither the log lines nor the audit carry the text or the reply", async () => {
      const lines: string[] = [];
      const logger = {
        info: (o: object) => lines.push(JSON.stringify(o)),
        warn: (o: object) => lines.push(JSON.stringify(o)),
      };
      const h = makeHarness({ logger, reactionApprove: true });
      const decision = askFor(h, SEND, sendToAlice);
      await flush();
      owner(h, "yes, but CANARY-REPLY no", { quotedMessageId: msgIdOf(h, 0) });
      owner(h, "yes CANARY-REPLY");
      owner(h, "1", { quotedMessageId: msgIdOf(h, 0) });
      await decision;
      const dump = JSON.stringify([lines, h.audit]);
      expect(dump).not.toContain("CANARY-TEXT");
      expect(dump).not.toContain("CANARY-REPLY");
      expect(dump).toContain('"route":"quote"');
    });
  });

  // A reply in free words read by the interpreter. The locks are structural and equal to those of the other routes.
  describe("Given a verdict from the card interpreter (decideInterpreted)", () => {
    const interpreted = (
      h: Harness,
      approvalId: string,
      verb: "yes" | "no",
      quotedMessageId: string | null = null,
    ) =>
      h.service.decideInterpreted({
        approvalId,
        verb,
        messageId: `R-${Math.random().toString(16).slice(2)}`,
        timestamp: (h.sender.sent.at(-1)?.timestamp ?? 0) + 1000,
        quotedMessageId,
      });
    const onlyId = (h: Harness) => h.service.openCardBriefs()[0]?.id ?? "";

    it("when it says yes for a pending request, then it is approved with route bare", async () => {
      const h = makeHarness();
      const decision = askFor(h, SEND, sendToAlice);
      await flush();
      expect(h.service.openCardBriefs()).toEqual([
        { id: onlyId(h), kind: "approval", requestMessageId: msgIdOf(h, 0) },
      ]);
      expect(interpreted(h, onlyId(h), "yes")).toEqual({ matched: true, outcome: "approved" });
      await expect(decision).resolves.toMatchObject({ behavior: "allow" });
      expect(decided(h)[0]?.route).toBe(ApprovalReplyRoute.Bare);
    });

    it("when it says no, then the request is denied", async () => {
      const h = makeHarness();
      const decision = askFor(h, SEND, sendToAlice);
      await flush();
      expect(interpreted(h, onlyId(h), "no")).toEqual({ matched: true, outcome: "denied" });
      await expect(decision).resolves.toMatchObject({ behavior: "deny" });
    });

    it("when the request came from a tainted run, then words alone need the quote and the quote decides", async () => {
      const h = makeHarness();
      h.runs.start("run-t", true);
      const decision = askFor(h, SEND, sendToAlice, "tu-1", "run-t");
      await flush();
      expect(interpreted(h, onlyId(h), "yes")).toEqual({ matched: true, outcome: "needs_quote" });
      expect(h.service.listPending()).toHaveLength(1);
      expect(interpreted(h, onlyId(h), "yes", msgIdOf(h, 0))).toEqual({ matched: true, outcome: "approved" });
      await expect(decision).resolves.toMatchObject({ behavior: "allow" });
      expect(decided(h)[0]?.route).toBe(ApprovalReplyRoute.Quote);
    });

    it("when the request is above plainReplyMaxTier, then words alone need the quote", async () => {
      const h = makeHarness({ plainReplyMaxTier: "T1" });
      askFor(h, SEND, sendToAlice);
      await flush();
      expect(interpreted(h, onlyId(h), "yes")).toEqual({ matched: true, outcome: "needs_quote" });
      expect(h.service.listPending()).toHaveLength(1);
    });

    it("when the id is not an open card, then nothing is decided", async () => {
      const h = makeHarness();
      askFor(h, SEND, sendToAlice);
      await flush();
      expect(interpreted(h, "not-a-card", "yes")).toEqual({ matched: false });
      expect(h.service.listPending()).toHaveLength(1);
    });

    it("when the message is one the daemon sent itself (ledger), then nothing is decided", async () => {
      const h = makeHarness();
      askFor(h, SEND, sendToAlice);
      await flush();
      const out = h.service.decideInterpreted({
        approvalId: onlyId(h),
        verb: "yes",
        messageId: msgIdOf(h, 0),
        timestamp: h.clock.now(),
        quotedMessageId: null,
      });
      expect(out).toEqual({ matched: false });
      expect(h.service.listPending()).toHaveLength(1);
    });

    it("when the request already expired, then nothing runs", async () => {
      const h = makeHarness({ ttlMs: 600_000 });
      const decision = askFor(h, SEND, sendToAlice);
      await flush();
      const id = onlyId(h);
      h.clock.advance(601_000);
      await expect(decision).resolves.toMatchObject({ behavior: "deny" });
      expect(interpreted(h, id, "yes")).toEqual({ matched: false });
      expect(decided(h)).toEqual([]);
    });
  });
});
