import { CHAT_LIMITS, type ChatMessage, type ChatSendInput } from "@wa-agent/contracts";
import { describe, expect, it } from "vitest";
import { WaError } from "../../src/core/types.js";
import { SERVED_CHAT_RPC } from "../../src/web-channel/descriptor.js";
import { ownerRequestDetail } from "../helpers/owner-request-detail.js";
import { type Assembled, assemble, collector, IDLE_STATE } from "./helpers.js";

const send = (over: Partial<ChatSendInput> = {}): ChatSendInput => ({
  clientId: "c1",
  text: "Hello",
  ...over,
});

async function refusal(promise: Promise<unknown> | (() => unknown)): Promise<WaError> {
  try {
    await (typeof promise === "function" ? promise() : promise);
  } catch (error) {
    if (error instanceof WaError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

function ownerMessage(a: Assembled, over: Partial<ChatMessage> = {}): ChatMessage {
  return a.store.channelMessages.insert("web", {
    role: "owner",
    text: "earlier",
    replyTo: null,
    subjectId: null,
    clientId: `seed-${Math.random()}`,
    turnId: null,
    cards: [],
    attachments: [],
    pendingRefs: [],
    at: 1,
    ...over,
  }).message;
}

describe("the channel is off (AC-C-07)", () => {
  it("Given the setting false, when any chat route or the stream is called, then each answers channel_disabled and nothing is written or started", async () => {
    const a = assemble({ enabled: false });
    const calls: [string, () => unknown][] = [
      ["send", () => a.service.send(send())],
      ["history", () => a.service.history({})],
      ["search", () => a.service.search({ q: "x" })],
      ["state", () => a.service.state()],
      ["commands", () => a.service.commands()],
      ["cancel", () => a.service.cancel()],
      ["approval", () => a.service.decideApproval({ approvalId: "a", decision: "approve" })],
      ["gate", () => a.service.submitGateCode({ gateId: "g", code: "123456" })],
      ["new", () => a.service.newConversation()],
      ["presence", () => a.service.presence({ openTabs: 1 })],
      ["summaryGet", () => a.service.summaryGet()],
      ["summarySet", () => a.service.summarySet({ text: "x" })],
      ["summaryClear", () => a.service.summaryClear()],
      ["pin", () => a.service.pin({ messageId: "m" })],
      ["unpin", () => a.service.unpin({ messageId: "m" })],
      ["flag", () => a.service.flag({ messageId: "m", flag: "important" })],
      ["unflag", () => a.service.unflag({ messageId: "m", flag: "important" })],
      ["flagged", () => a.service.flagged({ flag: "important" })],
      ["fileList", () => a.service.fileList({ direction: "received" })],
      ["fileLink", () => a.service.fileLink({ fileId: "f" })],
      ["fileCleanup", () => a.service.fileCleanup({ olderThanDays: 1, dryRun: true })],
      ["stream", () => a.service.openEventStream(0)],
    ];
    // Every served method is covered by this list: a new route must be added here.
    expect(calls).toHaveLength(SERVED_CHAT_RPC.length + 1);
    for (const [name, call] of calls) {
      const error = await refusal(call);
      expect(error.details, name).toMatchObject({ reason: "channel_disabled" });
    }
    expect(a.store.conversations.get("web")).toBeNull();
    expect(a.store.channelMessages.page("web", { limit: 5 }).messages).toEqual([]);
    expect(a.store.channelEvents.lastSeq("web")).toBe(0);
    expect(a.turns.calls).toEqual([]);
  });

  it("Given the setting turned on after, when sending, then it works without rebuilding anything", async () => {
    const a = assemble({ enabled: false });
    await refusal(a.service.send(send()));
    a.config.enabled = true;
    expect((await a.service.send(send())).duplicate).toBe(false);
  });
});

describe("send", () => {
  it("Given a message, when sending, then it is stored with seq 1, announced on the journal and handed to the pipeline", async () => {
    const a = assemble();
    const seen = collector();
    a.journal.subscribe(null, seen.push);
    const out = await a.service.send(send({ subjectId: "subj-1", text: "Pay the invoice" }));
    expect(out.duplicate).toBe(false);
    expect(out.message).toMatchObject({
      seq: 1,
      role: "owner",
      text: "Pay the invoice",
      subjectId: "subj-1",
      clientId: "c1",
      replyTo: null,
      turnId: null,
    });
    expect(a.store.channelMessages.get("web", out.message.id)).toEqual(out.message);
    expect(seen.lines).toMatchObject([
      { type: "message.accepted", message: { id: out.message.id }, clientId: "c1" },
    ]);
    expect(a.turns.submitted).toEqual([
      {
        messageId: out.message.id,
        clientId: "c1",
        text: "Pay the invoice",
        subjectId: "subj-1",
        quotes: [],
        attachments: [],
        pendingRefs: [],
        receivedAt: out.message.at,
      },
    ]);
    expect(a.store.conversations.get("web")).not.toBeNull();
  });

  it("Given the same clientId twice, when sending, then there is one message and one turn (AC-C-20)", async () => {
    const a = assemble();
    const first = await a.service.send(send({ text: "one" }));
    const again = await a.service.send(send({ text: "something else entirely" }));
    expect(again).toEqual({ message: first.message, duplicate: true });
    expect(a.turns.submitted).toHaveLength(1);
    expect(a.store.channelMessages.page("web", { limit: 10 }).messages).toHaveLength(1);
    expect(
      a.store.channelEvents.after("web", 0).filter((row) => row.type === "message.accepted"),
    ).toHaveLength(1);
  });

  it("Given messages one after another, when sending, then seq grows by one", async () => {
    const a = assemble();
    const seqs = [];
    for (const id of ["a", "b", "c"]) seqs.push((await a.service.send(send({ clientId: id }))).message.seq);
    expect(seqs).toEqual([1, 2, 3]);
  });

  it("Given an empty text and no file, when sending, then it is refused as invalid input and nothing is stored", async () => {
    const a = assemble();
    for (const text of ["", "   \n\t"]) {
      const error = await refusal(a.service.send(send({ text })));
      expect(error.details).toMatchObject({ reason: "invalid_input" });
    }
    expect(a.store.channelMessages.page("web", { limit: 5 }).messages).toEqual([]);
    expect(a.turns.submitted).toEqual([]);
  });

  it("Given a text of the largest size, when sending, then it is kept whole", async () => {
    const a = assemble();
    const text = "x".repeat(CHAT_LIMITS.textMax);
    expect((await a.service.send(send({ text }))).message.text).toHaveLength(CHAT_LIMITS.textMax);
  });

  it("Given pending items the owner pointed at, when sending, then they are stored and given to the pipeline to resolve by id", async () => {
    const a = assemble();
    const pendingRefs = [
      { eventId: "ev-1", title: "Call the bank", titleVerified: true },
      { eventId: "ev-2", title: "Renew contract", titleVerified: false },
    ];
    const out = await a.service.send(send({ pendingRefs }));
    expect(out.message.pendingRefs).toEqual(pendingRefs);
    expect(a.turns.submitted[0]?.pendingRefs).toEqual(pendingRefs);
  });

  it("Given a reference that carries the dossier of the panel, when sending, then the turn gets the dossier and the stored message keeps only the plain reference", async () => {
    const a = assemble();
    const dossier = {
      status: "open" as const,
      openedAt: 1000,
      doneAt: null,
      doneBy: null,
      subject: null,
      detail: { text: "Suggested answer", by: "assistant" as const },
      origin: {
        type: "agent" as const,
        at: 1000,
        summary: "Asked",
        summaryVerified: false,
        messageText: null,
      },
      history: [],
      historyTruncated: false,
      chatLinks: 0,
    };
    const plain = { eventId: "ev-1", title: "Call the bank", titleVerified: false };

    const out = await a.service.send(send({ pendingRefs: [{ ...plain, dossier }] }));

    expect(out.message.pendingRefs).toEqual([plain]);
    expect(a.store.channelMessages.get("web", out.message.id)?.pendingRefs).toEqual([plain]);
    expect(a.turns.submitted[0]?.pendingRefs).toEqual([{ ...plain, dossier }]);
  });

  it("Given a turn queued behind another, when sending, then turn.queued carries the position", async () => {
    const a = assemble();
    a.turns.submitResult = { accepted: true, turnId: "t7", queuePosition: 1 };
    const seen = collector();
    a.journal.subscribe(null, seen.push);
    await a.service.send(send());
    expect(seen.lines.map((l) => l.type)).toEqual(["message.accepted", "turn.queued"]);
    expect(seen.lines[1]).toMatchObject({ turnId: "t7", position: 1 });
  });

  it("Given a turn that starts at once, when sending, then no turn.queued is published", async () => {
    const a = assemble();
    const seen = collector();
    a.journal.subscribe(null, seen.push);
    await a.service.send(send());
    expect(seen.lines.map((l) => l.type)).toEqual(["message.accepted"]);
  });

  it("Given a pipeline that already told the adapter the turn started, when the answer to send arrives, then turn.queued is not published late", async () => {
    const a = assemble();
    a.turns.submitResult = () => {
      a.adapter.onTurnEvent({ kind: "started", turnId: "t9" });
      return { accepted: true, turnId: "t9", queuePosition: 1 };
    };
    const seen = collector();
    a.journal.subscribe(null, seen.push);
    await a.service.send(send());
    expect(seen.lines.map((l) => l.type)).toEqual(["message.accepted", "turn.started"]);
  });

  it.each([
    ["paused", "paused"],
    ["disabled", "disabled"],
    ["rate_limited", "rate_limited"],
    ["usage_wait", "usage_wait"],
    ["too_large", "too_large"],
    ["empty", "empty"],
  ] as const)(
    "Given the pipeline refuses with %s, when sending, then the message stays and the owner gets a notice in the catalog words",
    async (reason, code) => {
      const a = assemble();
      a.turns.submitResult = { accepted: false, reason };
      const seen = collector();
      a.journal.subscribe(null, seen.push);
      const out = await a.service.send(send());
      expect(out.duplicate).toBe(false);
      expect(a.store.channelMessages.get("web", out.message.id)).not.toBeNull();
      expect(seen.lines.map((l) => l.type)).toEqual(["message.accepted", "notice"]);
      const notice = seen.lines[1];
      expect(notice).toMatchObject({ type: "notice", code });
      expect(notice?.type === "notice" && notice.text.length > 10).toBe(true);
    },
  );

  it("Given a pipeline that throws, when sending, then the message stays, the failure is logged without its text and the owner is told", async () => {
    const a = assemble();
    a.turns.submitThrows = new Error("boom");
    const seen = collector();
    a.journal.subscribe(null, seen.push);
    const out = await a.service.send(send({ text: "secret plan" }));
    expect(out.duplicate).toBe(false);
    expect(seen.lines.map((l) => l.type)).toEqual(["message.accepted", "notice"]);
    expect(seen.lines[1]).toMatchObject({ code: "error" });
    expect(JSON.stringify(a.logged)).not.toContain("secret plan");
  });
});

describe("quotes (AC-C-47, AC-C-48)", () => {
  it("Given a quote of a message of this conversation, when sending, then the message stores the excerpt and the pipeline gets the quoted text", async () => {
    const a = assemble();
    const original = ownerMessage(a, { text: "y".repeat(500) });
    const out = await a.service.send(send({ replyToId: original.id }));
    expect(out.message.replyTo).toEqual({ id: original.id, excerpt: "y".repeat(300) });
    expect(a.turns.submitted[0]?.quotes[0]).toMatchObject({
      messageId: original.id,
      role: "owner",
      text: "y".repeat(500),
    });
  });

  it("Given a quote of an assistant message, when sending, then the pipeline gets the trust mark (unknown turn counts as tainted)", async () => {
    const a = assemble();
    const receipt = await a.adapter.deliver({
      kind: "text",
      text: "Here you go",
      replyTo: null,
      turnId: "t0",
    });
    await a.service.send(send({ replyToId: receipt.messageId as string }));
    expect(a.turns.submitted[0]?.quotes[0]).toMatchObject({ role: "assistant", tainted: true });
  });

  it("Given a quote of a message of the other conversation, when sending, then it is refused as reply_other_conversation", async () => {
    const a = assemble();
    const other = a.store.channelMessages.insert("whatsapp", {
      role: "owner",
      text: "from the other channel",
      replyTo: null,
      subjectId: null,
      clientId: null,
      turnId: null,
      cards: [],
      attachments: [],
      pendingRefs: [],
      at: 1,
    }).message;
    const error = await refusal(a.service.send(send({ replyToId: other.id })));
    expect(error.details).toMatchObject({ reason: "reply_other_conversation" });
    expect(a.store.channelMessages.page("web", { limit: 5 }).messages).toEqual([]);
    expect(a.turns.submitted).toEqual([]);
  });

  it("Given three quotes, when sending, then the message keeps them in the order chosen, replyTo is the first and the pipeline gets the three texts in that order", async () => {
    const a = assemble();
    const [one, two, three] = [
      ownerMessage(a, { text: "one" }),
      ownerMessage(a, { text: "two" }),
      ownerMessage(a, { text: "three" }),
    ];
    const out = await a.service.send(send({ replyToIds: [three.id, one.id, two.id] }));
    expect(out.message.replyTos.map((quote) => quote.id)).toEqual([three.id, one.id, two.id]);
    expect(out.message.replyTo).toEqual(out.message.replyTos[0]);
    expect(a.turns.submitted[0]?.quotes.map((quote) => quote.text)).toEqual(["three", "one", "two"]);
    expect(a.store.channelMessages.get("web", out.message.id)?.replyTos).toEqual(out.message.replyTos);
  });

  it("Given the list and the older single id, when sending, then they are joined in order without repeating a message", async () => {
    const a = assemble();
    const [one, two] = [ownerMessage(a, { text: "one" }), ownerMessage(a, { text: "two" })];
    const out = await a.service.send(send({ replyToIds: [one.id, two.id, one.id], replyToId: two.id }));
    expect(out.message.replyTos.map((quote) => quote.id)).toEqual([one.id, two.id]);
    const legacy = await a.service.send(send({ clientId: "c2", replyToId: one.id }));
    expect(legacy.message.replyTos.map((quote) => quote.id)).toEqual([one.id]);
  });

  it("Given a quoted message that itself quoted another, when sending, then the other one follows in the prompt as a cascade item cited by the first", async () => {
    const a = assemble();
    const base = ownerMessage(a, { text: "the original" });
    const middle = await a.service.send(send({ clientId: "m", text: "middle", replyToId: base.id }));
    await a.service.send(send({ clientId: "top", text: "top", replyToId: middle.message.id }));
    const quotes = a.turns.submitted.at(-1)?.quotes ?? [];
    expect(quotes.map((quote) => quote.messageId)).toEqual([middle.message.id, base.id]);
    expect(quotes[0]?.depth).toBeUndefined();
    expect(quotes[1]).toMatchObject({ depth: 2, citedBy: [middle.message.id] });
  });

  it("Given the owner chooses both a message and the one it quotes, when sending, then nothing is repeated and the chosen one stays a choice", async () => {
    const a = assemble();
    const base = ownerMessage(a, { text: "the original" });
    const middle = await a.service.send(send({ clientId: "m", text: "middle", replyToId: base.id }));
    await a.service.send(send({ clientId: "top", text: "top", replyToIds: [middle.message.id, base.id] }));
    const quotes = a.turns.submitted.at(-1)?.quotes ?? [];
    expect(quotes.map((quote) => quote.messageId)).toEqual([middle.message.id, base.id]);
    expect(quotes.every((quote) => quote.depth === undefined)).toBe(true);
  });

  it("Given a chain of five messages, when sending, then the cascade stops at the third link", async () => {
    const a = assemble();
    let last = ownerMessage(a, { text: "m0" }).id;
    for (let index = 1; index <= 4; index += 1) {
      const sent = await a.service.send(send({ clientId: `c${index}`, text: `m${index}`, replyToId: last }));
      last = sent.message.id;
    }
    await a.service.send(send({ clientId: "top", text: "top", replyToId: last }));
    const quotes = a.turns.submitted.at(-1)?.quotes ?? [];
    expect(quotes.map((quote) => quote.text)).toEqual(["m4", "m3", "m2"]);
    expect(quotes.map((quote) => quote.depth)).toEqual([undefined, 2, 3]);
  });

  it("Given exactly 20 quotes, when sending, then it is accepted; given 21, then it is refused and nothing is stored", async () => {
    const a = assemble();
    const ids = Array.from(
      { length: CHAT_LIMITS.quotesMax + 1 },
      (_, i) => ownerMessage(a, { text: `m${i}` }).id,
    );
    const stored = a.store.channelMessages.page("web", { limit: 100 }).messages.length;
    const ok = await a.service.send(send({ replyToIds: ids.slice(0, CHAT_LIMITS.quotesMax) }));
    expect(ok.message.replyTos).toHaveLength(CHAT_LIMITS.quotesMax);
    const error = await refusal(a.service.send(send({ clientId: "c2", replyToIds: ids })));
    expect(error.details).toMatchObject({ reason: "invalid_input" });
    expect(a.store.channelMessages.page("web", { limit: 100 }).messages).toHaveLength(stored + 1);
    expect(a.turns.submitted).toHaveLength(1);
  });

  it("Given one quote of a list from the other conversation, when sending, then the whole message is refused", async () => {
    const a = assemble();
    const mine = ownerMessage(a);
    const other = a.store.channelMessages.insert("whatsapp", {
      role: "owner",
      text: "from the other channel",
      replyTo: null,
      subjectId: null,
      clientId: null,
      turnId: null,
      cards: [],
      attachments: [],
      pendingRefs: [],
      at: 1,
    }).message;
    const error = await refusal(a.service.send(send({ replyToIds: [mine.id, other.id] })));
    expect(error.details).toMatchObject({ reason: "reply_other_conversation" });
    expect(a.turns.submitted).toEqual([]);
  });

  it("Given a quote of a message that does not exist, when sending, then it is refused as message_not_found", async () => {
    const a = assemble();
    const error = await refusal(a.service.send(send({ replyToId: "nope" })));
    expect(error.details).toMatchObject({ reason: "message_not_found" });
    expect(error.code).toBe("NOT_FOUND");
  });

  it("Given a quote repeated with the same clientId after the original is gone, when sending, then the duplicate still answers", async () => {
    const a = assemble();
    const original = ownerMessage(a);
    const first = await a.service.send(send({ replyToId: original.id }));
    const again = await a.service.send(send({ replyToId: "gone-by-now" }));
    expect(again).toEqual({ message: first.message, duplicate: true });
  });
});

describe("attachments", () => {
  const record = (over: Record<string, unknown> = {}) => ({
    id: "f1",
    hash: "c".repeat(64),
    name: "invoice.pdf",
    mime: "application/pdf",
    size: 1234,
    kind: "document" as const,
    origin: "owner" as const,
    available: true,
    conversationId: "web" as const,
    messageId: null,
    createdAt: 1,
    lastUsedAt: 1,
    ...over,
  });

  it("Given a file the owner uploaded, when sending a text with it, then the message carries it and the file is linked to the message", async () => {
    const a = assemble();
    a.store.channelFiles.insert(record());
    const out = await a.service.send(send({ text: "", attachmentIds: ["f1", "f1"] }));
    expect(out.message.attachments).toMatchObject([{ id: "f1", name: "invoice.pdf", size: 1234 }]);
    expect(out.message.attachments[0]).not.toHaveProperty("conversationId");
    expect(a.store.channelFiles.get("f1")?.messageId).toBe(out.message.id);
    expect(a.turns.submitted[0]?.attachments).toHaveLength(1);
  });

  it.each([
    ["unknown", undefined],
    ["of the other conversation", record({ conversationId: "whatsapp" })],
    ["no longer on disk", record({ available: false })],
  ])(
    "Given a file that is %s, when sending, then it is refused as not found and nothing is stored",
    async (_name, row) => {
      const a = assemble();
      if (row) a.store.channelFiles.insert(row);
      const error = await refusal(a.service.send(send({ attachmentIds: ["f1"] })));
      expect(error.details).toMatchObject({ reason: "not_found" });
      expect(a.store.channelMessages.page("web", { limit: 5 }).messages).toEqual([]);
    },
  );
});

describe("history and search", () => {
  async function conversation(count: number) {
    const a = assemble();
    for (let i = 1; i <= count; i++) await a.service.send(send({ clientId: `c${i}`, text: `message ${i}` }));
    return a;
  }

  it("Given 120 messages, when asking with no cursor, then it gives the newest 50 in order and says there are more before", async () => {
    const a = await conversation(120);
    const page = a.service.history({});
    expect(page.messages.map((m) => m.seq)).toEqual(Array.from({ length: 50 }, (_, i) => i + 71));
    expect(page).toMatchObject({ hasMoreBefore: true, hasMoreAfter: false });
  });

  it("Given a cursor, when asking for the page before it, then it gives the messages below it and says there are more after", async () => {
    const a = await conversation(120);
    const page = a.service.history({ before: 71, limit: 20 });
    expect(page.messages.map((m) => m.seq)).toEqual(Array.from({ length: 20 }, (_, i) => i + 51));
    expect(page).toMatchObject({ hasMoreBefore: true, hasMoreAfter: true });
    const first = a.service.history({ before: 11, limit: 50 });
    expect(first.messages).toHaveLength(10);
    expect(first.hasMoreBefore).toBe(false);
  });

  it("Given a message in the middle, when asking around it, then the page holds it with messages on both sides", async () => {
    const a = await conversation(120);
    const target = a.store.channelMessages.page("web", { limit: 120 }).messages[59] as ChatMessage;
    const page = a.service.history({ around: target.id, limit: 20 });
    const seqs = page.messages.map((m) => m.seq);
    expect(seqs).toContain(target.seq);
    expect(seqs.length).toBe(20);
    expect(Math.min(...seqs)).toBeLessThan(target.seq);
    expect(Math.max(...seqs)).toBeGreaterThan(target.seq);
    expect(page).toMatchObject({ hasMoreBefore: true, hasMoreAfter: true });
  });

  it("Given a message near the end, when asking around it, then there is nothing more after", async () => {
    const a = await conversation(30);
    const last = a.store.channelMessages.page("web", { limit: 1 }).messages[0] as ChatMessage;
    const page = a.service.history({ around: last.id, limit: 10 });
    expect(page.messages.at(-1)?.seq).toBe(last.seq);
    expect(page.hasMoreAfter).toBe(false);
  });

  it("Given around and before together, when asking, then around wins; given an unknown message, then message_not_found", async () => {
    const a = await conversation(10);
    const target = a.store.channelMessages.page("web", { limit: 10 }).messages[4] as ChatMessage;
    expect(
      a.service.history({ around: target.id, before: 2, limit: 4 }).messages.map((m) => m.seq),
    ).toContain(target.seq);
    const error = await refusal(() => a.service.history({ around: "nope" }));
    expect(error.details).toMatchObject({ reason: "message_not_found" });
  });

  it("Given an empty conversation, when reading it, then the page is empty with nothing more on either side", () => {
    const a = assemble();
    expect(a.service.history({})).toEqual({ messages: [], hasMoreBefore: false, hasMoreAfter: false });
  });

  it("Given a search, when asking, then it finds by the literal text, newest first, and a wildcard is just a character", async () => {
    const a = await conversation(5);
    await a.service.send(send({ clientId: "pct", text: "100% done" }));
    const found = a.service.search({ q: "message", limit: 3 });
    expect(found.results.map((r) => r.seq)).toEqual([5, 4, 3]);
    expect(a.service.search({ q: "%" }).results.map((r) => r.seq)).toEqual([6]);
    expect(a.service.search({ q: "zzz" }).results).toEqual([]);
  });
});

describe("message flags", () => {
  const flagEvents = (a: Assembled) =>
    a.store.channelEvents
      .after("web", 0, 50)
      .filter((entry) => entry.type === "message.flagged")
      .map((entry) => entry.payload);

  it("Given messages of every role, When each gets a flag, Then the answer carries the flags in the order of the list", () => {
    const a = assemble();
    const owner = ownerMessage(a);
    const assistant = ownerMessage(a, { role: "assistant", clientId: null });
    const system = ownerMessage(a, { role: "system", clientId: null });

    expect(a.service.flag({ messageId: owner.id, flag: "decision" }).flags).toEqual(["decision"]);
    expect(a.service.flag({ messageId: owner.id, flag: "important" }).flags).toEqual([
      "important",
      "decision",
    ]);
    expect(a.service.flag({ messageId: assistant.id, flag: "track" }).flags).toEqual(["track"]);
    expect(a.service.flag({ messageId: system.id, flag: "resolved" }).flags).toEqual(["resolved"]);
    expect(a.store.channelMessages.get("web", owner.id)?.flags).toEqual(["important", "decision"]);
  });

  it("Given a flag already on the message, When it is put again, Then nothing changes and no event is added", () => {
    const a = assemble();
    const message = ownerMessage(a);
    a.service.flag({ messageId: message.id, flag: "important" });

    const again = a.service.flag({ messageId: message.id, flag: "important" });

    expect(again.flags).toEqual(["important"]);
    expect(flagEvents(a)).toEqual([{ messageId: message.id, flags: ["important"] }]);
  });

  it("Given two flags, When one is taken off, Then the other stays; taking off a flag it lacks changes nothing", () => {
    const a = assemble();
    const message = ownerMessage(a);
    a.service.flag({ messageId: message.id, flag: "important" });
    a.service.flag({ messageId: message.id, flag: "follow_up" });

    expect(a.service.unflag({ messageId: message.id, flag: "important" }).flags).toEqual(["follow_up"]);
    expect(a.service.unflag({ messageId: message.id, flag: "important" }).flags).toEqual(["follow_up"]);
    expect(flagEvents(a)).toEqual([
      { messageId: message.id, flags: ["important"] },
      { messageId: message.id, flags: ["important", "follow_up"] },
      { messageId: message.id, flags: ["follow_up"] },
    ]);
  });

  it("Given an unknown message, When flagged or unflagged, Then it is message_not_found", async () => {
    const a = assemble();
    const flag = await refusal(() => a.service.flag({ messageId: "ghost", flag: "important" }));
    const unflag = await refusal(() => a.service.unflag({ messageId: "ghost", flag: "important" }));
    expect(flag.details).toMatchObject({ reason: "message_not_found" });
    expect(unflag.details).toMatchObject({ reason: "message_not_found" });
  });

  it("Given messages with different flags, When listed by a flag, Then only those come, newest first, with their flags", () => {
    const a = assemble();
    const first = ownerMessage(a, { text: "first" });
    const second = ownerMessage(a, { text: "second" });
    const third = ownerMessage(a, { text: "third" });
    a.service.flag({ messageId: first.id, flag: "decision" });
    a.service.flag({ messageId: second.id, flag: "important" });
    a.service.flag({ messageId: third.id, flag: "decision" });
    a.service.flag({ messageId: third.id, flag: "resolved" });

    const { results } = a.service.flagged({ flag: "decision" });

    expect(results.map((hit) => [hit.messageId, hit.excerpt, hit.flags])).toEqual([
      [third.id, "third", ["decision", "resolved"]],
      [first.id, "first", ["decision"]],
    ]);
    expect(a.service.flagged({ flag: "track" }).results).toEqual([]);
    expect(a.service.flagged({ flag: "decision", limit: 1 }).results).toHaveLength(1);
  });
});

describe("state and control", () => {
  it("Given the pipeline state and pins, when reading the state, then it carries the last event id and everything the contract lists", async () => {
    const a = assemble();
    const m = await a.service.send(send({ text: "keep this" }));
    a.store.channelMessages.setPinned("web", m.message.id, 99);
    a.turns.pipelineState = {
      status: "queued",
      turnId: "t5",
      queuePosition: 2,
      resetAt: null,
      contextPercent: 41.5,
      pendingApprovals: [
        { approvalId: "ap1", summary: "Send", destination: "Team", expiresAt: 5, messageId: "m1" },
      ],
      pendingGate: { gateId: "g1", reason: "loosen", attemptsLeft: 3, expiresAt: 6, messageId: "m2" },
    };
    a.turns.summaryValue = { text: "long text", at: 77, edited: true };
    expect(a.service.state()).toEqual({
      lastEventId: 1,
      status: "queued",
      queuePosition: 2,
      turnId: "t5",
      pins: [{ messageId: m.message.id, seq: 1, role: "owner", excerpt: "keep this", pinnedAt: 99 }],
      pendingApprovals: [
        { approvalId: "ap1", summary: "Send", destination: "Team", expiresAt: 5, messageId: "m1" },
      ],
      pendingGate: { gateId: "g1", reason: "loosen", attemptsLeft: 3, expiresAt: 6, messageId: "m2" },
      contextPercent: 41.5,
      summary: { at: 77, edited: true },
      resetAt: null,
    });
  });

  it("Given a turn that starts now, when reading the state, then the queue position is null, not zero", () => {
    const a = assemble();
    a.turns.pipelineState = { ...IDLE_STATE, status: "working", turnId: "t1", queuePosition: 0 };
    expect(a.service.state()).toMatchObject({
      status: "working",
      queuePosition: null,
      summary: null,
      pins: [],
    });
  });

  it("Given the pipeline, when asking for commands and cancelling, then both are passed through", () => {
    const a = assemble();
    expect(a.service.commands()).toEqual({ commands: [{ name: "new", description: "Start from scratch" }] });
    expect(a.service.cancel()).toEqual({ cancelled: true });
    a.turns.cancelResult = { cancelled: false };
    expect(a.service.cancel()).toEqual({ cancelled: false });
  });

  it("Given approval decisions, when deciding, then the answer is the state and a second decision's refusal reaches the caller", async () => {
    const a = assemble();
    expect(await a.service.decideApproval({ approvalId: "ap1", decision: "approve" })).toEqual({
      state: "approved",
    });
    expect(a.turns.calls).toContain("decideApproval:ap1:approve");
    a.turns.approvalError = new WaError("POLICY_DENIED", "done", { reason: "already_resolved" });
    const error = await refusal(a.service.decideApproval({ approvalId: "ap1", decision: "reject" }));
    expect(error.details).toMatchObject({ reason: "already_resolved" });
  });

  it("Given a code for a gate, when submitting, then the gate gets it and it appears nowhere: not in events, messages, logs or state", async () => {
    const a = assemble();
    const seen = collector();
    a.journal.subscribe(null, seen.push);
    a.turns.gateError = new WaError("POLICY_DENIED", "wrong code", {
      reason: "gate_denied",
      attemptsLeft: 2,
    });
    const error = await refusal(a.service.submitGateCode({ gateId: "g1", code: "483920" }));
    expect(error.details).toMatchObject({ reason: "gate_denied", attemptsLeft: 2 });
    a.turns.gateError = null;
    expect(await a.service.submitGateCode({ gateId: "g1", code: "112358" })).toEqual({
      result: "accepted",
      attemptsLeft: 3,
    });
    expect(a.turns.gateCodes).toEqual(["483920", "112358"]);
    const everything = JSON.stringify([
      seen.lines,
      a.logged,
      a.store.channelMessages.page("web", { limit: 50 }).messages,
      a.store.channelEvents.after("web", 0),
      a.service.state(),
    ]);
    expect(everything).not.toContain("483920");
    expect(everything).not.toContain("112358");
  });

  it("Given a new conversation, when the pipeline announced the rotation itself, then it is announced once", () => {
    const a = assemble();
    const seen = collector();
    a.journal.subscribe(null, seen.push);
    a.turns.onNewConversation = () => a.adapter.onTurnEvent({ kind: "rotated", summaryAt: null });
    expect(a.service.newConversation()).toEqual({ rotatedAt: 1_800_000_000_500 });
    expect(seen.lines.filter((l) => l.type === "context.rotated")).toHaveLength(1);
    expect(a.store.conversations.get("web")).not.toBeNull();
  });

  it("Given a new conversation, when the pipeline said nothing, then the other tabs are told, with no summary written at this rotation", () => {
    const a = assemble();
    a.turns.summaryValue = { text: "s", at: 55, edited: false };
    const seen = collector();
    a.journal.subscribe(null, seen.push);
    a.service.newConversation();
    expect(seen.lines).toMatchObject([{ type: "context.rotated", summaryAt: null }]);
    expect(a.store.channelMessages.page("web", { limit: 5 }).messages).toMatchObject([
      { role: "system", text: "", cards: [{ kind: "notice", code: "context_rotated" }] },
    ]);
  });

  it("Given the number of open tabs, when reporting presence, then the pipeline gets it with the time", () => {
    const a = assemble();
    expect(a.service.presence({ openTabs: 2 })).toEqual({});
    expect(a.turns.presence).toEqual([{ openTabs: 2, at: a.clock.now() }]);
  });
});

describe("the event stream (AC-C-11)", () => {
  function open(a: Assembled, after: number | null) {
    const lines: unknown[] = [];
    let accept = true;
    const controller = new AbortController();
    const stream = a.service.openEventStream(after);
    const done = Promise.resolve(
      stream.run(
        {
          write: (chunk) => {
            for (const line of chunk.split("\n").filter(Boolean)) lines.push(JSON.parse(line));
            return accept;
          },
        },
        controller.signal,
      ),
    );
    return { stream, lines, done, close: () => controller.abort(), refuse: () => (accept = false) };
  }

  it("Given events 1 to 3, when a client asks for the ones after 1, then it gets 2 and 3, then live ones", async () => {
    const a = assemble();
    for (const id of ["a", "b", "c"]) await a.service.send(send({ clientId: id }));
    const s = open(a, 1);
    expect(s.stream.contentType).toBe("application/x-ndjson");
    expect(s.lines.map((l) => (l as { id: number }).id)).toEqual([2, 3]);
    await a.service.send(send({ clientId: "d" }));
    expect(s.lines.map((l) => (l as { id: number }).id)).toEqual([2, 3, 4]);
    s.close();
    await s.done;
  });

  it("Given a turn in progress, when a client connects, then one snapshot follows the replay with the id of the last stored event", async () => {
    const a = assemble();
    await a.service.send(send());
    a.adapter.onTurnEvent({ kind: "started", turnId: "t1" });
    a.adapter.onTurnEvent({ kind: "delta", turnId: "t1", offset: 0, text: "Working on it" });
    const s = open(a, 0);
    expect(s.lines).toMatchObject([
      { type: "message.accepted", id: 1 },
      { type: "turn.started", id: 2 },
      { type: "assistant.snapshot", id: 2, turnId: "t1", text: "Working on it" },
    ]);
    s.close();
    await s.done;
  });

  it("Given no cursor, when a client connects, then it starts from now", async () => {
    const a = assemble();
    await a.service.send(send());
    const s = open(a, null);
    expect(s.lines).toEqual([]);
    s.close();
    await s.done;
  });

  it("Given an idle stream, when the clock passes 15 seconds, then a ping line arrives each time", async () => {
    const a = assemble();
    const s = open(a, null);
    a.clock.advance(14_999);
    expect(s.lines).toEqual([]);
    a.clock.advance(1);
    expect(s.lines).toEqual([{ type: "ping" }]);
    a.clock.advance(15_000);
    expect(s.lines).toEqual([{ type: "ping" }, { type: "ping" }]);
    s.close();
    await s.done;
    a.clock.advance(60_000);
    expect(s.lines).toHaveLength(2);
    expect(a.clock.pendingTimers).toBe(0);
  });

  it("Given a client that closes, when events come, then it is unsubscribed and no timer is left", async () => {
    const a = assemble();
    const s = open(a, null);
    expect(a.journal.subscribers).toBe(1);
    s.close();
    await s.done;
    expect(a.journal.subscribers).toBe(0);
    expect(a.clock.pendingTimers).toBe(0);
  });

  it("Given a client that is already gone, when the stream starts, then it ends at once", async () => {
    const a = assemble();
    const controller = new AbortController();
    controller.abort();
    await a.service.openEventStream(null).run({ write: () => true }, controller.signal);
    expect(a.journal.subscribers).toBe(0);
  });

  it("Given a client that cannot take more, when an event comes, then the stream ends and unsubscribes", async () => {
    const a = assemble();
    const s = open(a, null);
    s.refuse();
    await a.service.send(send());
    await s.done;
    expect(a.journal.subscribers).toBe(0);
  });

  it("Given a client that cannot take the replay, when it starts, then the stream ends without leaving a subscription", async () => {
    const a = assemble();
    await a.service.send(send());
    let accept = true;
    const done = a.service.openEventStream(0).run(
      {
        write: () => {
          accept = false;
          return accept;
        },
      },
      new AbortController().signal,
    );
    await done;
    expect(a.journal.subscribers).toBe(0);
    expect(a.clock.pendingTimers).toBe(0);
  });

  it("Given a stream, when events carry files, then only the reference travels (no bytes, no path)", async () => {
    const a = assemble();
    const s = open(a, null);
    a.adapter.onTurnEvent({
      kind: "file",
      turnId: "t1",
      messageId: "m1",
      file: {
        id: "f1",
        hash: "d".repeat(64),
        name: "a.pdf",
        mime: "application/pdf",
        size: 5,
        kind: "document",
        origin: "assistant",
        available: true,
      },
    });
    expect(Object.keys((s.lines[0] as { file: object }).file).sort()).toEqual(
      ["available", "hash", "id", "kind", "mime", "name", "origin", "size"].sort(),
    );
    s.close();
    await s.done;
  });
});

describe("quote tools: wa_chat_get_message and wa_chat_quote_chain", () => {
  async function chain(a: Assembled) {
    const base = ownerMessage(a, { text: "the original" });
    const middle = await a.service.send(send({ clientId: "m", text: "middle", replyToId: base.id }));
    const top = await a.service.send(send({ clientId: "top", text: "top", replyToId: middle.message.id }));
    a.turns.webRuns.set("run1", "turn-1");
    return { base, middle: middle.message, top: top.message };
  }

  it("Given a message, when read, then the whole text comes with author, time, trust mark and no cut", async () => {
    const a = assemble();
    const { base } = await chain(a);
    const read = await a.service.readMessage("run1", { messageId: base.id });
    expect(read).toMatchObject({
      messageId: base.id,
      author: "owner",
      trust: "owner",
      text: "the original",
      totalChars: 12,
      offset: 0,
      returnedChars: 12,
      nextOffset: null,
    });
    expect(a.turns.taintedRuns).toEqual([]);
  });

  it("Given a text longer than the page, when read page by page, then the pages join back into the whole text and the last has no nextOffset", async () => {
    const a = assemble();
    const long = ownerMessage(a, { text: "abcdefghij".repeat(10) });
    a.turns.webRuns.set("run1", "turn-1");
    const parts: string[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const page = await a.service.readMessage("run1", { messageId: long.id, offset, limit: 30 });
      parts.push(page.text);
      offset = page.nextOffset;
    }
    expect(parts.map((part) => part.length)).toEqual([30, 30, 30, 10]);
    expect(parts.join("")).toBe("abcdefghij".repeat(10));
  });

  it("Given a message of the assistant from a turn that read third-party text, when read, then it is marked untrusted and the run becomes tainted", async () => {
    const a = assemble();
    const note = a.store.channelMessages.insert("web", {
      role: "assistant",
      text: "from a page",
      replyTo: null,
      subjectId: null,
      clientId: null,
      turnId: null,
      cards: [],
      attachments: [],
      pendingRefs: [],
      at: 2,
    }).message;
    a.turns.webRuns.set("run1", "turn-1");
    const read = await a.service.readMessage("run1", { messageId: note.id });
    expect(read.trust).toBe("tainted");
    expect(read.trustNote).toMatch(/untrusted data/);
    expect(a.turns.taintedRuns).toEqual(["run1"]);
  });

  it("Given a message that does not exist or a run that is not the chat's, when read, then it is refused", async () => {
    const a = assemble();
    const { base } = await chain(a);
    expect((await refusal(a.service.readMessage("run1", { messageId: "ghost" }))).details).toMatchObject({
      reason: "message_not_found",
    });
    expect(
      (await refusal(a.service.readMessage("whatsapp-run", { messageId: base.id }))).details,
    ).toMatchObject({
      reason: "not_web_turn",
    });
    expect((await refusal(a.service.quoteChain(null, { messageId: base.id }))).details).toMatchObject({
      reason: "not_web_turn",
    });
  });

  it("Given a chain of quotes, when listed, then each item is a reference with size and who cites it, and no item has a text", async () => {
    const a = assemble();
    const { base, middle, top } = await chain(a);
    const result = await a.service.quoteChain("run1", { messageId: top.id });
    expect(result.items).toEqual([
      expect.objectContaining({ messageId: middle.id, depth: 1, citedBy: [top.id], chars: 6 }),
      expect.objectContaining({ messageId: base.id, depth: 2, citedBy: [middle.id], chars: 12 }),
    ]);
    expect(JSON.stringify(result)).not.toContain("the original");
    expect(result.more).toBe(false);
  });

  it("Given depth 1, when listed, then only the direct quotes come and more says there is another link", async () => {
    const a = assemble();
    const { middle, top } = await chain(a);
    const result = await a.service.quoteChain("run1", { messageId: top.id, depth: 1 });
    expect(result.items.map((item) => item.messageId)).toEqual([middle.id]);
    expect(result.more).toBe(true);
  });
});

describe("the reply quotes the owner's message when the conversation moved on", () => {
  const deliver = (a: Assembled, turnId: string, text: string) =>
    a.adapter.deliver({ kind: "text", text, replyTo: null, turnId, purpose: "reply" });

  it("Given the owner's message is still the last one, when the assistant answers, then the reply does not quote it", async () => {
    const a = assemble();
    const sent = await a.service.send(send({ clientId: "one", text: "first" }));
    await deliver(a, "t1", "answer");
    const reply = a.service.history({}).messages.at(-1);
    expect(reply?.role).toBe("assistant");
    expect(reply?.replyTo).toBeNull();
    expect(sent.message.id).toBeDefined();
  });

  it("Given another message came after it, when the assistant answers, then the reply quotes the owner's message and every part of the turn does too", async () => {
    const a = assemble();
    const first = await a.service.send(send({ clientId: "one", text: "first" }));
    a.turns.submitResult = { accepted: true, turnId: "t2", queuePosition: 1 };
    await a.service.send(send({ clientId: "two", text: "second" }));
    await deliver(a, "t1", "answer one");
    await deliver(a, "t1", "more of answer one");
    const replies = a.service.history({}).messages.filter((message) => message.role === "assistant");
    expect(replies.map((reply) => reply.replyTo?.id)).toEqual([first.message.id, first.message.id]);
  });
});

describe("adjusting a request of the daemon with the assistant", () => {
  const lookup = (details: Record<string, ReturnType<typeof ownerRequestDetail>>) => ({
    detail: (key: string) => details[key] ?? null,
  });

  it("Given a key the hub knows, When the owner sends, Then the message keeps the reference, the event carries it and the turn receives the detail", async () => {
    const detail = ownerRequestDetail();
    const a = assemble({ ownerRequests: lookup({ "approval:a1": detail }) });
    const seen = collector();
    a.journal.subscribe(null, seen.push);

    const out = await a.service.send(send({ text: "Change the greeting", ownerRequestKey: "approval:a1" }));

    expect(out.message.ownerRequest).toEqual({ key: "approval:a1", title: detail.title });
    expect(a.store.channelMessages.get("web", out.message.id)?.ownerRequest).toEqual(
      out.message.ownerRequest,
    );
    expect(seen.lines).toMatchObject([
      { type: "message.accepted", message: { ownerRequest: { key: "approval:a1" } } },
    ]);
    expect(a.turns.submitted[0]?.ownerRequest).toEqual({ key: "approval:a1", detail });
  });

  it("Given a key nobody knows, When the owner sends, Then it is refused as not found and nothing is stored or started", async () => {
    const a = assemble({ ownerRequests: lookup({}) });

    const error = await refusal(a.service.send(send({ ownerRequestKey: "approval:gone" })));

    expect(error.details).toMatchObject({ reason: "not_found" });
    expect(a.store.channelMessages.findByClientId("web", "c1")).toBeNull();
    expect(a.turns.submitted).toEqual([]);
  });

  it("Given no hub at all, When the owner sends with a key, Then it is refused as not found", async () => {
    const a = assemble();

    const error = await refusal(a.service.send(send({ ownerRequestKey: "approval:a1" })));

    expect(error.details).toMatchObject({ reason: "not_found" });
  });

  it("Given a request that cannot be adjusted, When the owner sends with its key, Then it is refused as not decidable", async () => {
    const detail = ownerRequestDetail({
      key: "card:c1",
      kind: "card",
      actions: { approve: false, deny: false, code: false, adjust: false, answerOn: "whatsapp" },
    });
    const a = assemble({ ownerRequests: lookup({ "card:c1": detail }) });

    const error = await refusal(a.service.send(send({ ownerRequestKey: "card:c1" })));

    expect(error.details).toMatchObject({ reason: "not_decidable" });
    expect(a.turns.submitted).toEqual([]);
  });

  it("Given a send without a key, When the owner sends, Then the message has no reference", async () => {
    const a = assemble({ ownerRequests: lookup({}) });

    const out = await a.service.send(send());

    expect(out.message.ownerRequest).toBeUndefined();
    expect(a.turns.submitted[0]?.ownerRequest).toBeUndefined();
  });
});
