import type { ChatStreamLine } from "@wa-agent/contracts";
import { describe, expect, it } from "vitest";
import { WEB_CAPABILITIES, WebChannelAdapter } from "../../src/web-channel/adapter.js";
import { ChatJournal } from "../../src/web-channel/journal.js";
import type { WebChannelLogger } from "../../src/web-channel/types.js";
import { FakeClock } from "../helpers/fake-clock.js";
import { collector, openStore } from "./helpers.js";

function setup(options: { tainted?: (turnId: string) => boolean | null } = {}) {
  const clock = new FakeClock();
  const store = openStore(clock);
  const journal = new ChatJournal({ events: store.channelEvents, clock });
  const warnings: object[] = [];
  const logger: WebChannelLogger = {
    warn: (obj) => warnings.push(typeof obj === "string" ? { msg: obj } : obj),
    error: () => undefined,
  };
  const adapter = new WebChannelAdapter({
    stores: store,
    journal,
    clock,
    logger,
    ...(options.tainted ? { isTurnTainted: options.tainted } : {}),
  });
  const seen = collector();
  journal.subscribe(null, seen.push);
  return { clock, store, journal, adapter, seen, warnings };
}

const types = (lines: ChatStreamLine[]) => lines.map((line) => line.type);

describe("capabilities (spec 1.7)", () => {
  it("Given the web adapter, when reading its capabilities, then it writes Markdown, never splits and streams with buttons and files", () => {
    const { adapter } = setup();
    expect(adapter.id).toBe("web");
    expect(adapter.capabilities).toEqual(WEB_CAPABILITIES);
    expect(adapter.capabilities).toMatchObject({
      format: "markdown",
      maxPartChars: null,
      streaming: true,
      buttons: true,
      files: true,
    });
  });
});

describe("deliver", () => {
  it("Given a final text, when delivering, then the message is stored with the next seq and published with its turn", async () => {
    const { adapter, store, seen } = setup();
    const receipt = await adapter.deliver({ kind: "text", text: "**Done**", replyTo: null, turnId: "t1" });
    const stored = store.channelMessages.page("web", { limit: 10 }).messages;
    expect(stored).toMatchObject([
      { role: "assistant", text: "**Done**", seq: 1, turnId: "t1", clientId: null },
    ]);
    expect(receipt).toMatchObject({ messageId: stored[0]?.id, parts: 1 });
    expect(seen.lines).toMatchObject([
      { type: "assistant.message", turnId: "t1", message: { text: "**Done**" } },
    ]);
    await adapter.deliver({ kind: "text", text: "Second", replyTo: null, turnId: "t1" });
    expect(store.channelMessages.page("web", { limit: 10 }).messages.map((m) => m.seq)).toEqual([1, 2]);
  });

  it("Given a text that answers a quoted message, when delivering, then the reply points at it with the stored excerpt", async () => {
    const { adapter, store, seen } = setup();
    const { message: original } = store.channelMessages.insert("web", {
      role: "owner",
      text: "x".repeat(400),
      replyTo: null,
      subjectId: null,
      clientId: "c1",
      turnId: null,
      cards: [],
      attachments: [],
      pendingRefs: [],
      at: 1,
    });
    await adapter.deliver({
      kind: "text",
      text: "ok",
      replyTo: { conversationId: "web", messageId: original.id },
      turnId: "t1",
    });
    const reply = seen.lines.find((line) => line.type === "assistant.message");
    expect(reply).toMatchObject({ message: { replyTo: { id: original.id } } });
    expect(reply?.type === "assistant.message" ? reply.message.replyTo?.excerpt.length : 0).toBe(300);
  });

  it("Given a text of no turn, when delivering, then it still reaches the screen as its own turn", async () => {
    const { adapter, seen } = setup();
    const receipt = await adapter.deliver({
      kind: "text",
      text: "from the daemon",
      replyTo: null,
      turnId: null,
    });
    expect(seen.lines[0]).toMatchObject({ type: "assistant.message", turnId: receipt.messageId });
  });

  it("Given the echo of a voice note, when delivering, then nothing is stored", async () => {
    const { adapter, store, seen } = setup();
    const receipt = await adapter.deliver({
      kind: "text",
      text: "heard: hi",
      replyTo: null,
      turnId: "t1",
      purpose: "transcript_echo",
    });
    expect(receipt).toMatchObject({ messageId: null, parts: 0 });
    expect(store.channelMessages.page("web", { limit: 10 }).messages).toEqual([]);
    expect(seen.lines).toEqual([]);
  });

  it("Given a notice, when delivering, then it is published as an event and stored as no message", async () => {
    const { adapter, store, seen } = setup();
    const receipt = await adapter.deliver({ kind: "notice", code: "usage_wait", text: "Back at 14:00." });
    expect(seen.lines).toMatchObject([{ type: "notice", code: "usage_wait", text: "Back at 14:00." }]);
    expect(receipt.messageId).toBeNull();
    expect(store.channelMessages.page("web", { limit: 10 }).messages).toEqual([]);
  });

  it("Given a file or a voice reply, when delivering, then the adapter says it does not deliver those yet", async () => {
    const { adapter } = setup();
    await expect(
      adapter.deliver({
        kind: "file",
        name: "a.pdf",
        mime: "application/pdf",
        source: { type: "path", path: "/x" },
        caption: null,
      }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED" });
    await expect(adapter.deliver({ kind: "voice", path: "/x.ogg", seconds: 3 })).rejects.toMatchObject({
      code: "UNSUPPORTED",
    });
  });

  it("Given the adapter, when it is told about presence, then nothing happens (the chat shows turn events instead)", () => {
    const { adapter, seen } = setup();
    adapter.setActivity();
    expect(seen.lines).toEqual([]);
  });
});

describe("text deltas (AC-C-09 and AC-C-11, adapter side)", () => {
  it("Given three deltas inside 80 ms, when the batch time passes, then they go out as one delta whose text and offset are right", () => {
    const { adapter, clock, seen } = setup();
    adapter.onTurnEvent({ kind: "started", turnId: "t1" });
    adapter.onTurnEvent({ kind: "delta", turnId: "t1", offset: 0, text: "Hel" });
    clock.advance(30);
    adapter.onTurnEvent({ kind: "delta", turnId: "t1", offset: 3, text: "lo, " });
    adapter.onTurnEvent({ kind: "delta", turnId: "t1", offset: 7, text: "world" });
    expect(types(seen.lines)).toEqual(["turn.started"]);
    clock.advance(50);
    expect(seen.lines.at(-1)).toMatchObject({
      type: "assistant.delta",
      turnId: "t1",
      offset: 0,
      text: "Hello, world",
    });
    expect(types(seen.lines)).toEqual(["turn.started", "assistant.delta"]);
  });

  it("Given deltas in several batches, when concatenated by offset, then they equal the final text", async () => {
    const { adapter, clock, seen } = setup();
    adapter.onTurnEvent({ kind: "started", turnId: "t1" });
    const pieces = ["One ", "two ", "three ", "four"];
    let offset = 0;
    for (const piece of pieces) {
      adapter.onTurnEvent({ kind: "delta", turnId: "t1", offset, text: piece });
      offset += piece.length;
      clock.advance(100);
    }
    let rebuilt = "";
    for (const line of seen.lines) {
      if (line.type === "assistant.delta") rebuilt = rebuilt.slice(0, line.offset) + line.text;
    }
    expect(rebuilt).toBe("One two three four");
    expect(seen.lines.filter((l) => l.type === "assistant.delta")).toHaveLength(4);
  });

  it("Given text waiting in the batch, when a tool starts, then the text goes out first so the order is kept", () => {
    const { adapter, seen } = setup();
    adapter.onTurnEvent({ kind: "started", turnId: "t1" });
    adapter.onTurnEvent({ kind: "delta", turnId: "t1", offset: 0, text: "Let me look." });
    adapter.onTurnEvent({
      kind: "tool",
      turnId: "t1",
      toolCallId: "c1",
      tool: "wa_x",
      phase: "started",
      label: "Looking it up",
      ok: null,
      durationMs: null,
    });
    expect(types(seen.lines)).toEqual(["turn.started", "assistant.delta", "tool.started"]);
  });

  it("Given a turn in progress, when a client connects, then it gets the text so far as one snapshot and then the deltas that follow continue it", () => {
    const { adapter, clock, journal } = setup();
    adapter.onTurnEvent({ kind: "started", turnId: "t1" });
    adapter.onTurnEvent({ kind: "delta", turnId: "t1", offset: 0, text: "Part one. " });
    clock.advance(80);
    adapter.onTurnEvent({ kind: "delta", turnId: "t1", offset: 10, text: "Waiting " });
    const late = collector();
    journal.subscribe(0, late.push);
    // The batch that was still waiting went to the old clients; the new one starts from the whole text.
    expect(late.lines).toMatchObject([
      { type: "turn.started", id: 1 },
      { type: "assistant.snapshot", id: 1, turnId: "t1", text: "Part one. Waiting " },
    ]);
    adapter.onTurnEvent({ kind: "delta", turnId: "t1", offset: 18, text: "more" });
    clock.advance(80);
    expect(late.lines.at(-1)).toMatchObject({ type: "assistant.delta", offset: 18, text: "more" });
  });

  it("Given a delivered final message, when a client connects before the turn ends, then there is no snapshot repeating the text", async () => {
    const { adapter, clock, journal } = setup();
    adapter.onTurnEvent({ kind: "started", turnId: "t1" });
    adapter.onTurnEvent({ kind: "delta", turnId: "t1", offset: 0, text: "Final." });
    clock.advance(80);
    await adapter.deliver({ kind: "text", text: "Final.", replyTo: null, turnId: "t1" });
    const late = collector();
    journal.subscribe(0, late.push);
    expect(types(late.lines)).toEqual(["turn.started", "assistant.message"]);
  });

  it("Given a finished turn, when a client connects, then there is no snapshot", () => {
    const { adapter, journal } = setup();
    adapter.onTurnEvent({ kind: "started", turnId: "t1" });
    adapter.onTurnEvent({ kind: "delta", turnId: "t1", offset: 0, text: "x" });
    adapter.onTurnEvent({ kind: "finished", turnId: "t1", durationMs: 5 });
    const late = collector();
    journal.subscribe(0, late.push);
    expect(types(late.lines)).toEqual(["turn.started", "turn.finished"]);
  });

  it("Given an offset inside the text already written, when the delta comes, then the tail is replaced as the clients do", () => {
    const { adapter, clock, seen } = setup();
    adapter.onTurnEvent({ kind: "started", turnId: "t1" });
    adapter.onTurnEvent({ kind: "delta", turnId: "t1", offset: 0, text: "Let me check." });
    clock.advance(80);
    adapter.onTurnEvent({ kind: "delta", turnId: "t1", offset: 0, text: "Done." });
    clock.advance(80);
    const deltas = seen.lines.filter((l) => l.type === "assistant.delta");
    expect(deltas).toMatchObject([
      { offset: 0, text: "Let me check." },
      { offset: 0, text: "Done." },
    ]);
  });

  it("Given an offset past the end, when the delta comes, then it is published at the real end so the clients stay consistent", () => {
    const { adapter, clock, seen } = setup();
    adapter.onTurnEvent({ kind: "started", turnId: "t1" });
    adapter.onTurnEvent({ kind: "delta", turnId: "t1", offset: 0, text: "abc" });
    clock.advance(80);
    adapter.onTurnEvent({ kind: "delta", turnId: "t1", offset: 50, text: "def" });
    clock.advance(80);
    expect(seen.lines.at(-1)).toMatchObject({ type: "assistant.delta", offset: 3, text: "def" });
  });

  it("Given a delta of a turn whose start was never seen, when it comes, then it is followed anyway", () => {
    const { adapter, clock, seen } = setup();
    adapter.onTurnEvent({ kind: "delta", turnId: "t9", offset: 0, text: "hi" });
    clock.advance(80);
    expect(seen.lines).toMatchObject([{ type: "assistant.delta", turnId: "t9", offset: 0, text: "hi" }]);
  });

  it("Given an empty delta, when it comes, then nothing is published", () => {
    const { adapter, clock, seen } = setup();
    adapter.onTurnEvent({ kind: "started", turnId: "t1" });
    adapter.onTurnEvent({ kind: "delta", turnId: "t1", offset: 0, text: "" });
    clock.advance(200);
    expect(types(seen.lines)).toEqual(["turn.started"]);
  });
});

describe("turn events", () => {
  it("Given the queue, start, tool and end of a turn, when the core reports them, then each becomes its chat event", () => {
    const { adapter, seen } = setup();
    adapter.onTurnEvent({ kind: "queued", turnId: "t1", position: 1 });
    adapter.onTurnEvent({ kind: "started", turnId: "t1" });
    adapter.onTurnEvent({
      kind: "tool",
      turnId: "t1",
      toolCallId: "c1",
      tool: "wa_x",
      phase: "started",
      label: "Looking it up",
      ok: null,
      durationMs: null,
    });
    adapter.onTurnEvent({
      kind: "tool",
      turnId: "t1",
      toolCallId: "c1",
      tool: "wa_x",
      phase: "finished",
      label: null,
      ok: true,
      durationMs: 42,
    });
    adapter.onTurnEvent({ kind: "finished", turnId: "t1", durationMs: 900 });
    expect(seen.lines).toMatchObject([
      { type: "turn.queued", id: 1, turnId: "t1", position: 1 },
      { type: "turn.started", id: 2 },
      { type: "tool.started", id: 3, toolCallId: "c1", tool: "wa_x", label: "Looking it up" },
      { type: "tool.finished", id: 4, toolCallId: "c1", ok: true, durationMs: 42 },
      { type: "turn.finished", id: 5, durationMs: 900 },
    ]);
  });

  it("Given a tool without a label, when it starts, then the screen still gets a readable one (the tool name), never arguments", () => {
    const { adapter, seen } = setup();
    adapter.onTurnEvent({
      kind: "tool",
      turnId: "t1",
      toolCallId: "c1",
      tool: "wa_panel_post",
      phase: "started",
      label: null,
      ok: null,
      durationMs: null,
    });
    expect(seen.lines[0]).toMatchObject({ type: "tool.started", label: "wa_panel_post" });
    expect(JSON.stringify(seen.lines)).not.toContain("input");
  });

  it("Given a failed turn, when the core reports it, then the reason goes through", () => {
    const { adapter, seen } = setup();
    adapter.onTurnEvent({ kind: "started", turnId: "t1" });
    adapter.onTurnEvent({ kind: "failed", turnId: "t1", reason: "cancelled" });
    expect(seen.lines.at(-1)).toMatchObject({ type: "turn.failed", turnId: "t1", reason: "cancelled" });
  });

  it("Given a queued event twice, a start before it, or position 0, when handled, then it is published at most once and never late", () => {
    const { adapter, seen } = setup();
    adapter.onTurnEvent({ kind: "queued", turnId: "a", position: 0 });
    adapter.noteQueued("a", 0);
    expect(seen.lines).toEqual([]);
    adapter.onTurnEvent({ kind: "queued", turnId: "b", position: 2 });
    adapter.noteQueued("b", 2);
    adapter.onTurnEvent({ kind: "started", turnId: "c" });
    adapter.noteQueued("c", 1);
    expect(seen.lines).toMatchObject([
      { type: "turn.queued", turnId: "b", position: 2 },
      { type: "turn.started", turnId: "c" },
    ]);
  });

  it("Given a rotation and a notice, when the core reports them, then they are published", () => {
    const { adapter, seen } = setup();
    adapter.onTurnEvent({ kind: "rotated", summaryAt: 5 });
    adapter.onTurnEvent({ kind: "notice", code: "paused", text: "Paused." });
    expect(seen.lines).toMatchObject([
      { type: "summary.updated" },
      { type: "context.rotated", summaryAt: 5 },
      { type: "notice", code: "paused", text: "Paused." },
    ]);
    expect(adapter.rotations).toBe(1);
  });

  it("Given a file event, when the core reports it, then file.ready carries the reference", () => {
    const { adapter, seen } = setup();
    const file = {
      id: "f1",
      hash: "a".repeat(64),
      name: "report.pdf",
      mime: "application/pdf",
      size: 10,
      kind: "document" as const,
      origin: "assistant" as const,
      available: true,
    };
    adapter.onTurnEvent({ kind: "file", turnId: "t1", messageId: "m1", file });
    expect(seen.lines).toMatchObject([{ type: "file.ready", messageId: "m1", file: { id: "f1" } }]);
  });

  it("Given an event the contract rejects, when the core reports it, then the adapter does not throw and logs it", () => {
    const { adapter, seen, warnings } = setup();
    expect(() => adapter.onTurnEvent({ kind: "started", turnId: "" })).not.toThrow();
    expect(seen.lines).toEqual([]);
    expect(warnings).toHaveLength(1);
  });
});

describe("approvals and gates (AC-C-17, card side)", () => {
  const requested = {
    kind: "approval" as const,
    turnId: "t1",
    approvalId: "ap1",
    phase: "requested" as const,
    summary: "Send the report to the team",
    destination: "Team group",
    expiresAt: 1_800_000_900_000,
    state: "pending" as const,
    via: null,
  };

  it("Given an approval request, when the core reports it, then a card message is stored and approval.requested points at it", () => {
    const { adapter, store, seen } = setup();
    adapter.onTurnEvent(requested);
    const [message] = store.channelMessages.page("web", { limit: 10 }).messages;
    expect(message).toMatchObject({
      role: "assistant",
      text: "",
      turnId: "t1",
      cards: [{ kind: "approval", approvalId: "ap1", state: "pending", via: null }],
    });
    expect(seen.lines).toMatchObject([
      { type: "assistant.message", message: { id: message?.id } },
      { type: "approval.requested", approvalId: "ap1", messageId: message?.id, destination: "Team group" },
    ]);
  });

  it("Given an approval request with warnings, when the core reports it, then the stored card carries them as data and a plain one carries none", () => {
    const { adapter, store } = setup();
    adapter.onTurnEvent({
      ...requested,
      thirdPartyContext: true,
      delegatedSession: false,
      strictRoute: true,
    });
    adapter.onTurnEvent({ ...requested, turnId: "t2", approvalId: "ap2" });

    const cards = store.channelMessages
      .page("web", { limit: 10 })
      .messages.flatMap((message) => message.cards);
    expect(cards.find((card) => card.kind === "approval" && card.approvalId === "ap1")).toMatchObject({
      thirdPartyContext: true,
      strictRoute: true,
    });
    const plain = cards.find((card) => card.kind === "approval" && card.approvalId === "ap2");
    expect(plain).toBeDefined();
    expect(plain).not.toHaveProperty("thirdPartyContext");
    expect(plain).not.toHaveProperty("strictRoute");
  });

  it("Given an approval request with warnings, when the core reports it, then approval.requested carries the same flags (the tray reads them) and a plain one carries none", () => {
    const { adapter, seen } = setup();
    adapter.onTurnEvent({
      ...requested,
      thirdPartyContext: true,
      delegatedSession: false,
      strictRoute: true,
    });
    adapter.onTurnEvent({ ...requested, turnId: "t2", approvalId: "ap2" });

    const events = seen.lines.filter((line) => line.type === "approval.requested");
    expect(events[0]).toMatchObject({ approvalId: "ap1", thirdPartyContext: true, strictRoute: true });
    expect(events[0]).not.toHaveProperty("delegatedSession");
    for (const key of ["thirdPartyContext", "delegatedSession", "strictRoute"]) {
      expect(events[1]).not.toHaveProperty(key);
    }
  });

  it("Given the card delivered and the event emitted, when both arrive, then there is one message for the approval", async () => {
    const { adapter, store } = setup();
    await adapter.deliver({
      kind: "card",
      turnId: "t1",
      card: {
        kind: "approval",
        approvalId: "ap1",
        summary: "Send the report to the team",
        destination: "Team group",
        expiresAt: 1_800_000_900_000,
        state: "pending",
        via: null,
      },
    });
    adapter.onTurnEvent(requested);
    expect(store.channelMessages.page("web", { limit: 10 }).messages).toHaveLength(1);
  });

  it("Given an approval decided on WhatsApp, when the core reports it, then the card shows it, message.updated and approval.resolved say so", () => {
    const { adapter, store, seen } = setup();
    adapter.onTurnEvent(requested);
    adapter.onTurnEvent({ ...requested, phase: "resolved", state: "approved", via: "whatsapp" });
    const [message] = store.channelMessages.page("web", { limit: 10 }).messages;
    expect(message?.cards).toMatchObject([{ kind: "approval", state: "approved", via: "whatsapp" }]);
    expect(seen.lines.slice(-2)).toMatchObject([
      {
        type: "message.updated",
        messageId: message?.id,
        fields: { cards: [{ state: "approved", via: "whatsapp" }] },
      },
      { type: "approval.resolved", approvalId: "ap1", decision: "approved", via: "whatsapp" },
    ]);
  });

  it("Given an approval nobody decided, when it expires, then the decision is expired and via is null", () => {
    const { adapter, seen } = setup();
    adapter.onTurnEvent(requested);
    adapter.onTurnEvent({ ...requested, phase: "resolved", state: "expired", via: null });
    expect(seen.lines.at(-1)).toMatchObject({ type: "approval.resolved", decision: "expired", via: null });
  });

  it("Given a gate request and its answer, when the core reports them, then the card and the events follow", () => {
    const { adapter, store, seen } = setup();
    const gate = {
      kind: "gate" as const,
      turnId: "t1",
      gateId: "g1",
      phase: "requested" as const,
      reason: "loosen_limit",
      attemptsLeft: 3,
      expiresAt: 1_800_000_900_000,
      state: "pending" as const,
    };
    adapter.onTurnEvent(gate);
    adapter.onTurnEvent({ ...gate, phase: "resolved", state: "accepted" });
    const [message] = store.channelMessages.page("web", { limit: 10 }).messages;
    expect(message?.cards).toMatchObject([{ kind: "gate", gateId: "g1", state: "accepted" }]);
    expect(seen.lines.filter((l) => l.type.startsWith("gate."))).toMatchObject([
      { type: "gate.requested", gateId: "g1", attemptsLeft: 3 },
      { type: "gate.resolved", gateId: "g1", result: "accepted" },
    ]);
    // No code appears anywhere: the adapter never receives one.
    expect(JSON.stringify(seen.lines)).not.toMatch(/\b\d{6}\b/);
  });

  it("Given a resolution for an approval this adapter never announced, when the core reports it, then the event still goes out", () => {
    const { adapter, seen } = setup();
    adapter.onTurnEvent({
      ...requested,
      approvalId: "other",
      phase: "resolved",
      state: "rejected",
      via: "web",
    });
    expect(seen.lines).toMatchObject([
      { type: "approval.resolved", approvalId: "other", decision: "rejected", via: "web" },
    ]);
  });

  it("Given a view card, when delivering, then it is a message of its own", async () => {
    const { adapter, store } = setup();
    await adapter.deliver({
      kind: "card",
      turnId: "t1",
      card: { kind: "view", viewId: "v1", title: "Weekly report" },
    });
    await adapter.deliver({
      kind: "card",
      turnId: "t1",
      card: { kind: "view", viewId: "v1", title: "Weekly report" },
    });
    expect(store.channelMessages.page("web", { limit: 10 }).messages).toHaveLength(2);
  });
});

describe("quoteOf (spec 3.4)", () => {
  async function withMessages() {
    const ctx = setup({
      tainted: (turnId) => (turnId === "clean" ? false : turnId === "dirty" ? true : null),
    });
    const { message: owner } = ctx.store.channelMessages.insert("web", {
      role: "owner",
      text: "Remind me tomorrow",
      replyTo: null,
      subjectId: null,
      clientId: "c1",
      turnId: null,
      cards: [],
      attachments: [
        {
          id: "f1",
          hash: "b".repeat(64),
          name: "notes.txt",
          mime: "text/plain",
          size: 3,
          kind: "document",
          origin: "owner",
          available: true,
        },
      ],
      pendingRefs: [],
      at: 1,
    });
    const answer = async (turnId: string | null, text: string) => {
      const receipt = await ctx.adapter.deliver({ kind: "text", text, replyTo: null, turnId });
      return receipt.messageId as string;
    };
    return { ...ctx, owner, answer };
  }

  it("Given an owner message, when quoted, then it comes back as the owner's text with its files", async () => {
    const { adapter, owner } = await withMessages();
    expect(await adapter.quoteOf({ conversationId: "web", messageId: owner.id })).toEqual({
      messageId: owner.id,
      role: "owner",
      text: "Remind me tomorrow",
      tainted: false,
      files: [{ id: "f1", name: "notes.txt" }],
    });
  });

  it("Given assistant messages, when quoted, then each carries the trust mark of its turn and unknown counts as tainted", async () => {
    const { adapter, answer } = await withMessages();
    const clean = await answer("clean", "from a clean turn");
    const dirty = await answer("dirty", "read third-party text");
    const unknown = await answer("other", "turn not known");
    const noTurn = await answer(null, "no turn at all");
    const tainted = async (id: string) =>
      (await adapter.quoteOf({ conversationId: "web", messageId: id }))?.tainted;
    expect(await tainted(clean)).toBe(false);
    expect(await tainted(dirty)).toBe(true);
    expect(await tainted(unknown)).toBe(true);
    expect(await tainted(noTurn)).toBe(true);
  });

  it("Given a message that is gone, or one of the other conversation, when quoted, then there is no text", async () => {
    const { adapter, owner } = await withMessages();
    expect(await adapter.quoteOf({ conversationId: "web", messageId: "nope" })).toBeNull();
    expect(await adapter.quoteOf({ conversationId: "whatsapp", messageId: owner.id })).toBeNull();
  });
});
