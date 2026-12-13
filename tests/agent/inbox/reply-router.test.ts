/**
 * Reply router: the pure decision and the adapter.
 */
import { describe, expect, it } from "vitest";
import { resolveUnquotedSessionTarget } from "../../../src/agent/approvals/reply-grammar.js";
import {
  createReplyRouter,
  decideReplyRoute,
  ReplyRouteDecisionKind as Kind,
  type OpenSessionQuestion,
  QuoteKind,
  type ReplyRouteFacts,
} from "../../../src/agent/inbox/reply-router.js";
import type { InboundCandidate } from "../../../src/core/agent-ports.js";
import { askFor, flush, makeHarness, SELF_JID } from "../approvals/harness.js";

const owner = (over: Partial<ReplyRouteFacts> = {}): ReplyRouteFacts => ({
  text: "1",
  fromMe: true,
  inSelfChat: true,
  forwarded: false,
  tainted: false,
  quote: QuoteKind.None,
  ...over,
});

describe("decideReplyRoute (pure)", () => {
  it("Given an owner `sim` without quote then the bare route; with `yes CODE` or a slash command then typed", () => {
    expect(decideReplyRoute(owner()).kind).toBe(Kind.Bare);
    expect(decideReplyRoute(owner({ text: "yes A7K2" })).kind).toBe(Kind.Typed);
    expect(decideReplyRoute(owner({ text: "/sessao A7K2 oi" })).kind).toBe(Kind.Typed);
  });

  it("Given a quote of a request or of a session question then quote precedence applies over the vocabulary", () => {
    expect(decideReplyRoute(owner({ quote: QuoteKind.ApprovalRequest })).kind).toBe(Kind.ApprovalQuote);
    expect(decideReplyRoute(owner({ text: "sqlite", quote: QuoteKind.SessionQuestion })).kind).toBe(
      Kind.SessionAnswer,
    );
  });

  it("Given a quote that matches nothing then it is ordinary even with `sim`", () => {
    expect(decideReplyRoute(owner({ quote: QuoteKind.Unrelated })).kind).toBe(Kind.Ordinary);
  });

  it("Given content from a session, web, notify or another person (tainted, not fromMe, other chat, forwarded) then never a reply", () => {
    for (const over of [
      { tainted: true },
      { fromMe: false },
      { inSelfChat: false },
      { forwarded: true },
      { tainted: true, text: "yes A7K2" },
      { tainted: true, quote: QuoteKind.SessionQuestion },
      { text: null },
    ] as Partial<ReplyRouteFacts>[]) {
      expect(decideReplyRoute(owner(over)).kind, JSON.stringify(over)).toBe(Kind.Ordinary);
    }
  });

  it("Given free text without a quote while a session question is open then it is ordinary (never forwarded to the session)", () => {
    expect(decideReplyRoute(owner({ text: "remind me to call Alice tomorrow at 9am" })).kind).toBe(
      Kind.Ordinary,
    );
    expect(decideReplyRoute(owner({ text: "A" })).kind).toBe(Kind.Ordinary);
  });
});

describe("ambiguous `A` with two open questions", () => {
  it("Given two open questions and an unquoted `A` then the guard returns ambiguous_target; one session name resolves it", () => {
    const names = ["train", "vault"];
    expect(resolveUnquotedSessionTarget("A", names)).toEqual({ ok: false, reason: "ambiguous_target" });
    expect(resolveUnquotedSessionTarget("A in the train one", names)).toEqual({
      ok: true,
      sessionName: "train",
    });
    expect(resolveUnquotedSessionTarget("train and vault", names)).toEqual({
      ok: false,
      reason: "ambiguous_target",
    });
  });
});

function setup(questions: OpenSessionQuestion[] = [], opts: Parameters<typeof makeHarness>[0] = {}) {
  const h = makeHarness(opts);
  const delivered: Array<{ q: OpenSessionQuestion; text: string }> = [];
  const byMessage = new Map<string, OpenSessionQuestion>(questions.map((q) => [`QMSG-${q.questionId}`, q]));
  const router = createReplyRouter({
    approvals: h.service,
    questions: {
      byQuestionMessageId: (id) => byMessage.get(id) ?? null,
      openQuestions: () => questions,
    },
    sessions: {
      deliver: async (q, text) => {
        delivered.push({ q, text });
        return true;
      },
    },
    selfJid: () => SELF_JID,
  });
  const cand = (text: string, over: Partial<InboundCandidate> = {}): InboundCandidate => ({
    messageId: `M-${Math.random().toString(16).slice(2)}`,
    chatJid: SELF_JID,
    seq: 1,
    timestamp: (h.sender.sent.at(-1)?.timestamp ?? 0) + 1000,
    receivedAt: 0,
    fromMe: true,
    kind: "text",
    text,
    forwarded: false,
    quotedMessageId: null,
    media: null,
    source: "phone",
    conversationId: "whatsapp",
    ...over,
  });
  return { h, router, delivered, cand };
}
const SEND = "mcp__wa__wa_send_text";
const sendToAlice = { chat: "Alice", text: "hello" };
const train: OpenSessionQuestion = { questionId: "q1", sessionName: "train" };
const vault: OpenSessionQuestion = { questionId: "q2", sessionName: "vault" };

describe("createReplyRouter (adapter)", () => {
  it("Example 1: a swipe-reply to a session question delivers the whole text to that session, no approval, and acks", async () => {
    const { router, delivered, cand, h } = setup([train]);
    const out = await router.route(cand("sqlite", { quotedMessageId: "QMSG-q1" }));
    expect(out).toMatchObject({ handled: true, route: "session_answer" });
    expect(out.handled && out.reply).toContain("train");
    expect(delivered).toEqual([{ q: train, text: "sqlite" }]);
    expect(h.audit).toEqual([]);
  });

  it("Example 2: an unquoted unrelated message while a question is open goes to the assistant and nothing reaches the session", async () => {
    const { router, delivered, cand } = setup([train]);
    const out = await router.route(cand("remind me to call Alice tomorrow at 9am"));
    expect(out).toEqual({ handled: false });
    expect(delivered).toEqual([]);
  });

  it("Example 3: an unquoted `A` with two open questions is ordinary text for the assistant", async () => {
    const { router, delivered, cand } = setup([train, vault]);
    expect(await router.route(cand("A"))).toEqual({ handled: false });
    expect(delivered).toEqual([]);
  });

  it("Given a tainted or foreign message quoting a session question then nothing is delivered", async () => {
    const { router, delivered, cand } = setup([train]);
    expect(await router.route(cand("sqlite", { quotedMessageId: "QMSG-q1" }), { tainted: true })).toEqual({
      handled: false,
    });
    expect(await router.route(cand("sqlite", { quotedMessageId: "QMSG-q1", fromMe: false }))).toEqual({
      handled: false,
    });
    expect(
      await router.route(cand("sqlite", { quotedMessageId: "QMSG-q1", chatJid: "x@s.whatsapp.net" })),
    ).toEqual({ handled: false });
    expect(delivered).toEqual([]);
  });

  it("Given a pending approval and a quoted `sim` then it is approved and the reply is a human ack", async () => {
    const { router, cand, h } = setup();
    const decision = askFor(h, SEND, sendToAlice);
    await flush();
    const out = await router.route(cand("1", { quotedMessageId: h.sender.sent[0]?.messageId ?? null }));
    expect(out).toMatchObject({ handled: true, route: "quote" });
    await expect(decision).resolves.toMatchObject({ behavior: "allow" });
  });

  it("Given one pending approval and one open question then a bare `sim` asks which, deciding nothing", async () => {
    const { router, cand, h } = setup([train]);
    askFor(h, SEND, sendToAlice);
    await flush();
    const out = await router.route(cand("1"));
    expect(out).toMatchObject({ handled: true, route: "bare" });
    expect(out.handled && out.reply).toBeTruthy();
    expect(h.service.listPending()).toHaveLength(1);
  });

  it("Given a typed `yes CODE` without a quote then the router leaves it to the command path", async () => {
    const { router, cand, h } = setup();
    askFor(h, SEND, sendToAlice);
    await flush();
    expect(await router.route(cand("yes A7K2"))).toEqual({ handled: false, typed: true });
    expect(await router.route(cand("/sessao A7K2 oi"))).toEqual({ handled: false, typed: true });
    expect(h.service.listPending()).toHaveLength(1);
  });

  it("Given the code of A quoting the message of B then the router answers with one notice and decides nothing", async () => {
    const { router, cand, h } = setup();
    askFor(h, SEND, sendToAlice, "tu-1");
    await flush();
    askFor(h, SEND, { chat: "Alice", text: "other" }, "tu-2");
    await flush();
    const out = await router.route(
      cand("yes A7K2", { quotedMessageId: h.sender.sent[1]?.messageId ?? null }),
    );
    expect(out).toMatchObject({ handled: true, route: "quote" });
    expect(out.handled && out.reply).toBeTruthy();
    expect(h.service.listPending()).toHaveLength(2);
  });

  it("Given the owner reaction hook with reactionApprove on then 👍 on the request message approves and returns an ack", async () => {
    const { router, h } = setup([], { reactionApprove: true });
    const decision = askFor(h, SEND, sendToAlice);
    await flush();
    const text = router.onReaction({
      chatJid: SELF_JID,
      messageId: h.sender.sent[0]?.messageId ?? "",
      senderJid: SELF_JID,
      emoji: "👍",
    });
    expect(text).toBeTruthy();
    await expect(decision).resolves.toMatchObject({ behavior: "allow" });
  });
});
