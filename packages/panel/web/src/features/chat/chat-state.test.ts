import { CHAT_EVENT_TYPES, type ChatSseData } from "@wa-agent/contracts";
import { describe, expect, it } from "vitest";
import { chatState, connection, event, message, ownerMessage, page } from "./chat-fixtures.js";
import {
  type ChatAction,
  type ChatState,
  chatReducer,
  initialChatState,
  type OutboxItem,
  statusLineOf,
  timelineOf,
} from "./chat-state.js";

const ready = (overrides: Partial<ChatState> = {}): ChatState => ({
  ...initialChatState,
  phase: "ready",
  ...overrides,
});

const apply = (state: ChatState, ...data: ChatSseData[]) =>
  data.reduce((acc, one) => chatReducer(acc, { type: "frame", data: one }), state);

const outbox = (clientId: string, text: string, overrides: Partial<OutboxItem> = {}): OutboxItem => ({
  clientId,
  text,
  subjectId: null,
  pendingRefs: [],
  replyTos: [],
  attachments: [],
  at: 1,
  status: "sending",
  failure: null,
  ...overrides,
});

describe("chat state: loading", () => {
  it("Given the first reading, When it arrives, Then the page, the state and the pending requests are in", () => {
    const approval = {
      approvalId: "ap1",
      summary: "Send the quote",
      destination: "Ana",
      expiresAt: 5,
      messageId: "m1",
    };
    const gate = { gateId: "g1", reason: "loosen", attemptsLeft: 3, expiresAt: 5, messageId: "m2" };
    const next = chatReducer(chatReducer(initialChatState, { type: "loading" }), {
      type: "loaded",
      state: chatState({
        lastEventId: 7,
        status: "working",
        turnId: "t1",
        pendingApprovals: [approval],
        pendingGate: gate,
      }),
      page: page([message({ id: "m1", seq: 1, text: "hello" })], { hasMoreBefore: true }),
    });
    expect(next.phase).toBe("ready");
    expect(next.messages.map((m) => m.id)).toEqual(["m1"]);
    expect(next.hasMoreBefore).toBe(true);
    expect(next.lastEventId).toBe(7);
    expect(next.status).toBe("working");
    expect(next.activeTurnId).toBe("t1");
    expect(next.approvals).toEqual([approval]);
    expect(next.gate).toEqual(gate);
  });

  it("Given events arrived before the first reading, When it ends, Then only the newer ones apply, in order", () => {
    let state = chatReducer(initialChatState, { type: "loading" });
    state = apply(
      state,
      event(5, { type: "turn.started", turnId: "t1" }),
      event(6, { type: "message.accepted", clientId: "c9", message: ownerMessage(9, "late", "c9") }),
    );
    expect(state.messages).toEqual([]);
    const next = chatReducer(state, {
      type: "loaded",
      state: chatState({ lastEventId: 5 }),
      page: page([]),
    });
    expect(next.messages.map((m) => m.id)).toEqual(["m9"]);
    // The turn.started of id 5 was already in the state it read: it must not bring "working" back.
    expect(next.status).toBe("ready");
    expect(next.lastEventId).toBe(6);
  });

  it("Given the running turn's tools came before the reading, When it ends, Then they are kept", () => {
    let state = chatReducer(initialChatState, { type: "loading" });
    state = apply(
      state,
      event(3, { type: "tool.started", turnId: "t1", toolCallId: "k1", tool: "search", label: "Searching" }),
      event(4, { type: "assistant.delta", turnId: "t1", offset: 0, text: "Hel" }),
    );
    const next = chatReducer(state, {
      type: "loaded",
      state: chatState({ lastEventId: 4, status: "working", turnId: "t1" }),
      page: page([]),
    });
    expect(next.turns.t1?.tools.map((tool) => tool.label)).toEqual(["Searching"]);
    expect(next.turns.t1?.live).toBe("Hel");
  });

  it.each([
    ["disabled" as const, "disabled"],
    ["unavailable" as const, "unavailable"],
    ["loadFailed" as const, "error"],
  ])("Given the reading fails as %s, Then the phase is %s", (type, phase) => {
    expect(chatReducer(initialChatState, { type }).phase).toBe(phase);
  });

  it("Given a ready chat, When a later reading fails, Then the chat stays and only the link is marked down", () => {
    const next = chatReducer(ready(), { type: "unavailable" });
    expect(next.phase).toBe("ready");
    expect(next.connected).toBe(false);
  });

  it("Given a reload, When the page arrives, Then the owner's unconfirmed messages and newer stream messages stay", () => {
    const state = ready({
      messages: [message({ id: "m1", seq: 1, text: "old" }), message({ id: "m3", seq: 3, text: "streamed" })],
      outbox: [outbox("c1", "waiting")],
      lastEventId: 9,
    });
    const next = chatReducer(state, {
      type: "loaded",
      state: chatState({ lastEventId: 8 }),
      page: page([message({ id: "m1", seq: 1, text: "fresh" }), message({ id: "m2", seq: 2, text: "two" })]),
    });
    expect(next.messages.map((m) => `${m.id}:${m.text}`)).toEqual(["m1:fresh", "m2:two", "m3:streamed"]);
    expect(next.outbox.map((item) => item.clientId)).toEqual(["c1"]);
    expect(next.lastEventId).toBe(9);
  });
});

describe("chat state: the events of the stream", () => {
  it("Given the same stored event twice, Then it applies once", () => {
    const accepted = event(1, {
      type: "message.accepted",
      clientId: "c1",
      message: ownerMessage(1, "hi", "c1"),
    });
    const state = apply(ready(), accepted, accepted);
    expect(state.messages).toHaveLength(1);
    expect(state.lastEventId).toBe(1);
  });

  it("Given an older event after a newer one, Then it is ignored", () => {
    const state = apply(
      ready(),
      event(5, { type: "turn.started", turnId: "t1" }),
      event(3, { type: "turn.queued", turnId: "t0", position: 2 }),
    );
    expect(state.status).toBe("working");
    expect(state.lastEventId).toBe(5);
  });

  it("Given message.accepted with a clientId, Then the owner's waiting message is replaced by the stored one", () => {
    const state = apply(
      ready({ outbox: [outbox("c1", "hi")] }),
      event(1, { type: "message.accepted", clientId: "c1", message: ownerMessage(1, "hi", "c1") }),
    );
    expect(state.outbox).toEqual([]);
    expect(state.messages.map((m) => m.text)).toEqual(["hi"]);
  });

  it("Given a resend of the same clientId, When the post answers, Then there is one message", () => {
    let state = ready({ outbox: [outbox("c1", "hi", { status: "failed", failure: "unreachable" })] });
    state = chatReducer(state, { type: "outboxRetry", clientId: "c1" });
    expect(state.outbox[0]?.status).toBe("sending");
    state = chatReducer(state, { type: "sendAccepted", message: ownerMessage(1, "hi", "c1") });
    state = apply(
      state,
      event(1, { type: "message.accepted", clientId: "c1", message: ownerMessage(1, "hi", "c1") }),
    );
    expect(state.messages).toHaveLength(1);
    expect(state.outbox).toEqual([]);
  });

  it("Given message.updated, Then the cards and the text change in place", () => {
    const base = ready({ messages: [message({ id: "m1", seq: 1, text: "a" })] });
    const state = apply(
      base,
      event(1, {
        type: "message.updated",
        messageId: "m1",
        fields: { text: "b", cards: [{ kind: "notice", code: "x", text: "y" }] },
      }),
    );
    expect(state.messages[0]?.text).toBe("b");
    expect(state.messages[0]?.cards).toHaveLength(1);
  });

  it("Given message.updated of an unknown message, Then nothing changes", () => {
    const base = ready();
    expect(
      apply(base, event(1, { type: "message.updated", messageId: "zzz", fields: { text: "b" } })).messages,
    ).toEqual([]);
  });

  it("Given a queued turn that starts and finishes, Then the status follows", () => {
    let state = apply(ready(), event(1, { type: "turn.queued", turnId: "t1", position: 2 }));
    expect(state.status).toBe("queued");
    expect(state.queuePosition).toBe(2);
    state = apply(state, event(2, { type: "turn.started", turnId: "t1" }));
    expect(state.status).toBe("working");
    expect(state.queuePosition).toBeNull();
    state = apply(state, event(3, { type: "turn.finished", turnId: "t1", durationMs: 10 }));
    expect(state.status).toBe("ready");
    expect(state.turns.t1?.ended).toBe("finished");
  });

  it("Given deltas, Then the text builds by offset and a repeated or overlapping delta heals the tail", () => {
    let state = apply(
      ready(),
      event(1, { type: "turn.started", turnId: "t1" }),
      event(1, { type: "assistant.delta", turnId: "t1", offset: 0, text: "Hel" }),
      event(1, { type: "assistant.delta", turnId: "t1", offset: 3, text: "lo wor" }),
    );
    expect(state.turns.t1?.live).toBe("Hello wor");
    // The same delta again changes nothing.
    state = apply(state, event(1, { type: "assistant.delta", turnId: "t1", offset: 3, text: "lo wor" }));
    expect(state.turns.t1?.live).toBe("Hello wor");
    // A restart from an earlier offset replaces the tail.
    state = apply(state, event(1, { type: "assistant.delta", turnId: "t1", offset: 5, text: "!" }));
    expect(state.turns.t1?.live).toBe("Hello!");
  });

  it("Given a snapshot, Then it replaces the text so far", () => {
    const state = apply(
      ready(),
      event(2, { type: "assistant.delta", turnId: "t1", offset: 0, text: "abc" }),
      event(2, { type: "assistant.snapshot", turnId: "t1", text: "abcdef" }),
      event(2, { type: "assistant.delta", turnId: "t1", offset: 6, text: "g" }),
    );
    expect(state.turns.t1?.live).toBe("abcdefg");
  });

  it("Given deltas and then the final message, Then the message replaces them and the next text starts fresh", () => {
    let state = apply(
      ready(),
      event(1, { type: "assistant.delta", turnId: "t1", offset: 0, text: "Partial" }),
      event(2, {
        type: "assistant.message",
        turnId: "t1",
        message: message({ id: "m2", seq: 2, text: "Final answer", turnId: "t1" }),
      }),
    );
    expect(state.turns.t1?.live).toBeNull();
    expect(state.messages.map((m) => m.text)).toEqual(["Final answer"]);
    state = apply(state, event(2, { type: "assistant.delta", turnId: "t1", offset: 0, text: "Next" }));
    expect(state.turns.t1?.live).toBe("Next");
  });

  it("Given tools start and finish, Then they show as steps with their state and duration, once each", () => {
    const state = apply(
      ready(),
      event(1, { type: "tool.started", turnId: "t1", toolCallId: "k1", tool: "search", label: "Searching" }),
      event(1, { type: "tool.started", turnId: "t1", toolCallId: "k1", tool: "search", label: "Searching" }),
      event(2, { type: "tool.finished", turnId: "t1", toolCallId: "k1", ok: true, durationMs: 120 }),
      event(3, { type: "tool.started", turnId: "t1", toolCallId: "k2", tool: "read", label: "Reading" }),
      event(4, { type: "tool.finished", turnId: "t1", toolCallId: "k2", ok: false, durationMs: 5 }),
    );
    expect(state.turns.t1?.tools).toEqual([
      { id: "k1", label: "Searching", phase: "ok", durationMs: 120 },
      { id: "k2", label: "Reading", phase: "failed", durationMs: 5 },
    ]);
  });

  it("Given an approval is requested and then decided elsewhere, Then it leaves the pending list and its card shows who", () => {
    const card = {
      kind: "approval" as const,
      approvalId: "ap1",
      summary: "Send",
      destination: null,
      expiresAt: 9,
      state: "pending" as const,
      via: null,
    };
    let state = ready({ messages: [message({ id: "m1", seq: 1, cards: [card] })] });
    state = apply(
      state,
      event(1, {
        type: "approval.requested",
        approvalId: "ap1",
        summary: "Send",
        destination: null,
        expiresAt: 9,
        messageId: "m1",
      }),
    );
    expect(state.approvals.map((a) => a.approvalId)).toEqual(["ap1"]);
    state = apply(
      state,
      event(2, { type: "approval.resolved", approvalId: "ap1", decision: "approved", via: "whatsapp" }),
    );
    expect(state.approvals).toEqual([]);
    expect(state.messages[0]?.cards[0]).toMatchObject({ state: "approved", via: "whatsapp" });
  });

  it("Given an approval requested with warnings and no card loaded, Then the tray item keeps them", () => {
    const flagged = apply(
      ready(),
      event(1, {
        type: "approval.requested",
        approvalId: "ap1",
        summary: "Send",
        destination: null,
        expiresAt: 9,
        messageId: "m-gone",
        thirdPartyContext: true,
        strictRoute: true,
      }),
      event(2, {
        type: "approval.requested",
        approvalId: "ap2",
        summary: "Send",
        destination: null,
        expiresAt: 9,
        messageId: "m-gone",
      }),
    );
    expect(flagged.approvals[0]).toMatchObject({ thirdPartyContext: true, strictRoute: true });
    expect(flagged.approvals[1]).not.toHaveProperty("thirdPartyContext");
  });

  it("Given an approval requested twice, Then it is listed once", () => {
    const requested = {
      type: "approval.requested" as const,
      approvalId: "ap1",
      summary: "Send",
      destination: null,
      expiresAt: 9,
      messageId: "m1",
    };
    const state = apply(ready(), event(1, requested), event(2, requested));
    expect(state.approvals).toHaveLength(1);
  });

  it("Given a code request and its answer, Then the gate is pending and then gone with its card", () => {
    const card = {
      kind: "gate" as const,
      gateId: "g1",
      reason: "x",
      attemptsLeft: 3,
      expiresAt: 9,
      state: "pending" as const,
    };
    let state = ready({ messages: [message({ id: "m1", seq: 1, cards: [card] })] });
    state = apply(
      state,
      event(1, { type: "gate.requested", gateId: "g1", reason: "x", attemptsLeft: 3, expiresAt: 9 }),
    );
    expect(state.gate?.gateId).toBe("g1");
    state = apply(state, event(2, { type: "gate.resolved", gateId: "g1", result: "accepted" }));
    expect(state.gate).toBeNull();
    expect(state.messages[0]?.cards[0]).toMatchObject({ state: "accepted" });
  });

  it("Given file.ready, Then the file joins the message's attachments once", () => {
    const file = {
      id: "f1",
      hash: null,
      name: "a.txt",
      mime: "text/plain",
      size: 1,
      kind: "document" as const,
      origin: "assistant" as const,
      available: true,
    };
    const base = ready({ messages: [message({ id: "m1", seq: 1 })] });
    const state = apply(
      base,
      event(1, { type: "file.ready", messageId: "m1", file }),
      event(2, { type: "file.ready", messageId: "m1", file }),
    );
    expect(state.messages[0]?.attachments).toEqual([file]);
  });

  it("Given a notice, Then a quiet line shows after the last message", () => {
    const state = apply(
      ready({ messages: [message({ id: "m1", seq: 1, text: "a" })] }),
      event(1, { type: "notice", code: "usage_wait", text: "waiting" }),
    );
    const kinds = timelineOf(state).map((item) => item.kind);
    expect(kinds).toEqual(["message", "quiet"]);
  });

  it.each([["cancelled" as const], ["timeout" as const], ["limit" as const], ["error" as const]])(
    "Given the turn fails as %s, Then the turn is over, the text stays as interrupted and a line says why",
    (reason) => {
      const state = apply(
        ready(),
        event(1, { type: "turn.started", turnId: "t1" }),
        event(1, { type: "assistant.delta", turnId: "t1", offset: 0, text: "half" }),
        event(2, { type: "turn.failed", turnId: "t1", reason }),
      );
      expect(state.status).toBe("ready");
      expect(state.turns.t1).toMatchObject({ live: "half", ended: "failed", failReason: reason });
      expect(state.quiet.map((line) => line.code)).toEqual([`turn_${reason}`]);
    },
  );

  it("Given the context rotated, Then a marker line is added", () => {
    const state = apply(ready(), event(1, { type: "context.rotated", summaryAt: null }));
    expect(state.quiet.map((line) => line.kind)).toEqual(["rotated"]);
  });

  it("Given a message is pinned and unpinned, Then its pin time follows", () => {
    const base = ready({ messages: [message({ id: "m1", seq: 1 })] });
    const pinned = apply(base, event(1, { type: "message.pinned", messageId: "m1" }));
    expect(pinned.messages[0]?.pinnedAt).not.toBeNull();
    expect(
      apply(pinned, event(2, { type: "message.unpinned", messageId: "m1" })).messages[0]?.pinnedAt,
    ).toBeNull();
  });

  it("Given a message is flagged from another tab, Then the loaded message shows the whole set, and a repeat changes nothing", () => {
    const base = ready({ messages: [message({ id: "m1", seq: 1 })] });
    const flagged = apply(
      base,
      event(1, { type: "message.flagged", messageId: "m1", flags: ["important", "decision"] }),
    );
    expect(flagged.messages[0]?.flags).toEqual(["important", "decision"]);
    const again = chatReducer(flagged, {
      type: "frame",
      data: event(2, { type: "message.flagged", messageId: "m1", flags: ["important", "decision"] }),
    });
    expect(again.messages).toBe(flagged.messages);
    expect(
      apply(flagged, event(3, { type: "message.flagged", messageId: "m1", flags: [] })).messages[0]?.flags,
    ).toEqual([]);
  });

  it("Given a flag event for a message that is not loaded, Then nothing changes", () => {
    const base = ready({ messages: [message({ id: "m1", seq: 1 })] });
    const after = apply(base, event(1, { type: "message.flagged", messageId: "far", flags: ["track"] }));
    expect(after.messages).toBe(base.messages);
  });

  it("Given the answer of a flag call, Then the message follows it without waiting for the event", () => {
    const base = ready({ messages: [message({ id: "m1", seq: 1 })] });
    const after = chatReducer(base, { type: "flagsSet", messageId: "m1", flags: ["resolved"] });
    expect(after.messages[0]?.flags).toEqual(["resolved"]);
  });

  it("Given summary.updated, Then nothing on screen changes", () => {
    const base = ready();
    expect(apply(base, event(1, { type: "summary.updated" })).messages).toEqual(base.messages);
  });

  it("Given the panel's connection event, Then the link follows and it never moves the resume point", () => {
    let state = ready({ lastEventId: 4 });
    state = apply(state, connection(false, "unavailable"));
    expect(state.connected).toBe(false);
    state = apply(state, connection(true));
    expect(state.connected).toBe(true);
    expect(state.lastEventId).toBe(4);
  });

  it("Given every type of event the contract lists, Then the reducer knows it (none is dropped silently)", () => {
    // One sample of each type; the reducer's switch has no default, so an unknown type would be a type error, and this
    // keeps the list of the tests tied to the contract's list.
    const samples: Record<string, ChatSseData> = {
      "message.accepted": event(1, {
        type: "message.accepted",
        clientId: "c",
        message: ownerMessage(1, "a", "c"),
      }),
      "message.updated": event(1, { type: "message.updated", messageId: "m1", fields: {} }),
      "turn.queued": event(1, { type: "turn.queued", turnId: "t", position: 1 }),
      "turn.started": event(1, { type: "turn.started", turnId: "t" }),
      "assistant.delta": event(1, { type: "assistant.delta", turnId: "t", offset: 0, text: "a" }),
      "assistant.snapshot": event(1, { type: "assistant.snapshot", turnId: "t", text: "a" }),
      "assistant.message": event(1, {
        type: "assistant.message",
        turnId: "t",
        message: message({ id: "m", seq: 1 }),
      }),
      "tool.started": event(1, { type: "tool.started", turnId: "t", toolCallId: "k", tool: "x", label: "X" }),
      "tool.finished": event(1, {
        type: "tool.finished",
        turnId: "t",
        toolCallId: "k",
        ok: true,
        durationMs: 1,
      }),
      "approval.requested": event(1, {
        type: "approval.requested",
        approvalId: "a",
        summary: "s",
        destination: null,
        expiresAt: 1,
        messageId: "m",
      }),
      "approval.resolved": event(1, {
        type: "approval.resolved",
        approvalId: "a",
        decision: "rejected",
        via: "web",
      }),
      "gate.requested": event(1, {
        type: "gate.requested",
        gateId: "g",
        reason: "r",
        attemptsLeft: 3,
        expiresAt: 1,
      }),
      "gate.resolved": event(1, { type: "gate.resolved", gateId: "g", result: "expired" }),
      "file.ready": event(1, {
        type: "file.ready",
        messageId: "m",
        file: {
          id: "f",
          hash: null,
          name: "n",
          mime: "m",
          size: 0,
          kind: "other",
          origin: "assistant",
          available: true,
        },
      }),
      notice: event(1, { type: "notice", code: "c", text: "t" }),
      "turn.finished": event(1, { type: "turn.finished", turnId: "t", durationMs: 1 }),
      "turn.failed": event(1, { type: "turn.failed", turnId: "t", reason: "error" }),
      "context.rotated": event(1, { type: "context.rotated", summaryAt: null }),
      "message.pinned": event(1, { type: "message.pinned", messageId: "m" }),
      "message.unpinned": event(1, { type: "message.unpinned", messageId: "m" }),
      "message.flagged": event(1, { type: "message.flagged", messageId: "m1", flags: ["important"] }),
      "summary.updated": event(1, { type: "summary.updated" }),
    };
    expect(Object.keys(samples).sort()).toEqual([...CHAT_EVENT_TYPES].sort());
    for (const sample of Object.values(samples)) {
      expect(() => chatReducer(ready(), { type: "frame", data: sample })).not.toThrow();
    }
  });
});

describe("chat state: what the owner does", () => {
  it("Given a message is sent and fails, Then it stays with its text, can be retried and can be discarded", () => {
    let state = chatReducer(ready(), { type: "outboxAdd", item: outbox("c1", "hello") });
    state = chatReducer(state, { type: "outboxFailed", clientId: "c1", failure: "unreachable" });
    expect(state.outbox[0]).toMatchObject({ status: "failed", failure: "unreachable", text: "hello" });
    state = chatReducer(state, { type: "outboxDiscard", clientId: "c1" });
    expect(state.outbox).toEqual([]);
  });

  it("Given an approval is decided here, Then it leaves the list and its card says it was decided in the panel", () => {
    const card = {
      kind: "approval" as const,
      approvalId: "ap1",
      summary: "s",
      destination: null,
      expiresAt: 1,
      state: "pending" as const,
      via: null,
    };
    const state = chatReducer(
      ready({
        approvals: [{ approvalId: "ap1", summary: "s", destination: null, expiresAt: 1, messageId: "m1" }],
        messages: [message({ id: "m1", seq: 1, cards: [card] })],
      }),
      { type: "approvalDecided", approvalId: "ap1", state: "approved" },
    );
    expect(state.approvals).toEqual([]);
    expect(state.messages[0]?.cards[0]).toMatchObject({ state: "approved", via: "web" });
  });

  it("Given a wrong code, Then the attempts left change; given the right one, Then the gate closes", () => {
    const gate = { gateId: "g1", reason: "r", attemptsLeft: 3, expiresAt: 1, messageId: "m1" };
    let state = chatReducer(ready({ gate }), { type: "gateAnswered", gateId: "g1", attemptsLeft: 2 });
    expect(state.gate?.attemptsLeft).toBe(2);
    state = chatReducer(state, { type: "gateClosed", gateId: "g1", state: "accepted" });
    expect(state.gate).toBeNull();
  });
});

describe("chat state: what the screen draws", () => {
  it("Given a turn that is working with a tool and no text yet, Then it shows as a live item with its steps", () => {
    const state = apply(
      ready(),
      event(1, { type: "turn.started", turnId: "t1" }),
      event(2, { type: "tool.started", turnId: "t1", toolCallId: "k1", tool: "x", label: "Searching" }),
    );
    const live = timelineOf(state).find((item) => item.kind === "live");
    expect(live?.kind === "live" && live.turn.tools.length).toBe(1);
  });

  it("Given the turn's answer is stored, Then its steps show above the first message of that turn only", () => {
    const state = apply(
      ready(),
      event(1, { type: "tool.started", turnId: "t1", toolCallId: "k1", tool: "x", label: "Searching" }),
      event(2, {
        type: "assistant.message",
        turnId: "t1",
        message: message({ id: "m1", seq: 1, text: "a", turnId: "t1" }),
      }),
      event(3, {
        type: "assistant.message",
        turnId: "t1",
        message: message({ id: "m2", seq: 2, text: "b", turnId: "t1" }),
      }),
    );
    const steps = timelineOf(state).flatMap((item) => (item.kind === "message" ? [item.steps.length] : []));
    expect(steps).toEqual([1, 0]);
  });

  it("Given each state of the status, Then the status line says the right thing", () => {
    expect(statusLineOf(ready(), true)).toEqual({ kind: "ready" });
    expect(statusLineOf(ready({ status: "working" }), true)).toEqual({ kind: "working" });
    expect(statusLineOf(ready({ status: "queued", queuePosition: 2 }), true)).toEqual({
      kind: "queued",
      ahead: 2,
    });
    expect(statusLineOf(ready({ status: "paused" }), true)).toEqual({ kind: "paused" });
    expect(statusLineOf(ready({ status: "usage_wait", resetAt: 5 }), true)).toEqual({
      kind: "usage_wait",
      resetAt: 5,
    });
    expect(statusLineOf(ready({ connected: false }), true)).toEqual({ kind: "offline" });
    expect(statusLineOf(ready(), false)).toEqual({ kind: "offline" });
  });
});

describe("chat state: actions are total", () => {
  it("Given every action type, Then none throws on a ready state", () => {
    const actions: ChatAction[] = [
      { type: "loading" },
      { type: "disabled" },
      { type: "unavailable" },
      { type: "loadFailed" },
      { type: "stateRefreshed", state: chatState() },
      { type: "outboxAdd", item: outbox("c", "t") },
      { type: "outboxFailed", clientId: "c", failure: "refused" },
      { type: "outboxRetry", clientId: "c" },
      { type: "outboxDiscard", clientId: "c" },
      { type: "sendAccepted", message: ownerMessage(1, "t", "c") },
      { type: "approvalDecided", approvalId: "a", state: "rejected" },
      { type: "gateAnswered", gateId: "g", attemptsLeft: 1 },
      { type: "gateClosed", gateId: "g", state: "expired" },
      { type: "pageMerged", page: page([message({ id: "m9", seq: 9 })]) },
      { type: "pinsSet", pins: [] },
    ];
    for (const action of actions) expect(() => chatReducer(ready(), action)).not.toThrow();
  });
});

describe("chat state: pins, transcripts and a page around a quote", () => {
  const pin = (messageId: string, seq: number, pinnedAt: number) => ({
    messageId,
    seq,
    role: "assistant" as const,
    excerpt: `ex ${messageId}`,
    pinnedAt,
  });

  it("Given the state has pins, When it is read, Then the strip has them in the order they were pinned", () => {
    const state = chatReducer(ready(), {
      type: "stateRefreshed",
      state: chatState({ pins: [pin("m2", 2, 20), pin("m1", 1, 10)] }),
    });
    expect(state.pins.map((one) => one.messageId)).toEqual(["m2", "m1"]);
  });

  it("Given a pin call answers with the list, When a newer pin arrives by event, Then the strip keeps the newest first", () => {
    const loaded = ready({
      messages: [message({ id: "m1", seq: 1, text: "um" }), message({ id: "m2", seq: 2, text: "dois" })],
    });
    const set = chatReducer(loaded, { type: "pinsSet", pins: [pin("m1", 1, 10)] });
    const both = apply(set, event(30, { type: "message.pinned", messageId: "m2" }));
    expect(both.pins.map((one) => one.messageId)).toEqual(["m2", "m1"]);
    const again = chatReducer(both, { type: "pinsSet", pins: [pin("m1", 1, 10), pin("m2", 2, 30)] });
    expect(again.pins.map((one) => one.messageId)).toEqual(["m2", "m1"]);
  });

  it("Given a message is pinned and then unpinned, Then the strip and the message follow the events", () => {
    const loaded = ready({ messages: [message({ id: "m1", seq: 1, text: "Texto   com\nquebra" })] });
    const pinned = apply(loaded, event(5, { type: "message.pinned", messageId: "m1" }));
    expect(pinned.messages[0]?.pinnedAt).not.toBeNull();
    expect(pinned.pins).toHaveLength(1);
    expect(pinned.pins[0]).toMatchObject({ messageId: "m1", excerpt: "Texto com quebra" });
    const unpinned = apply(pinned, event(6, { type: "message.unpinned", messageId: "m1" }));
    expect(unpinned.messages[0]?.pinnedAt).toBeNull();
    expect(unpinned.pins).toEqual([]);
  });

  it("Given a pin event for a message that is not loaded, Then the unpin still leaves the strip", () => {
    const state = ready({ pins: [pin("old", 1, 1)] });
    expect(apply(state, event(7, { type: "message.unpinned", messageId: "old" })).pins).toEqual([]);
    expect(apply(state, event(8, { type: "message.pinned", messageId: "far" })).pins).toEqual(state.pins);
  });

  it("Given a pinned file without text, Then the strip shows the file name", () => {
    const file = {
      id: "f1",
      hash: null,
      name: "planta.pdf",
      mime: "application/pdf",
      size: 10,
      kind: "document" as const,
      origin: "owner" as const,
      available: true,
    };
    const state = ready({ messages: [message({ id: "m1", seq: 1, attachments: [file] })] });
    expect(apply(state, event(5, { type: "message.pinned", messageId: "m1" })).pins[0]?.excerpt).toBe(
      "planta.pdf",
    );
  });

  it("Given a transcript arrives for a voice note, Then it is kept by message id", () => {
    const state = ready({ messages: [message({ id: "m1", seq: 1, role: "owner" })] });
    const next = apply(
      state,
      event(5, { type: "message.updated", messageId: "m1", fields: { transcript: "pode comprar o piso" } }),
    );
    expect(next.transcripts).toEqual({ m1: "pode comprar o piso" });
  });

  it("Given a page fetched around an old message, Then it joins the messages without moving the rest", () => {
    const state = ready({ messages: [message({ id: "m10", seq: 10 })], hasMoreBefore: true });
    const next = chatReducer(state, {
      type: "pageMerged",
      page: page([message({ id: "m4", seq: 4 }), message({ id: "m10", seq: 10, text: "other" })], {
        hasMoreBefore: true,
        hasMoreAfter: false,
      }),
    });
    expect(next.messages.map((one) => one.id)).toEqual(["m4", "m10"]);
    expect(next.messages[1]?.text).toBe("");
    expect(next.hasMoreBefore).toBe(true);
    expect(next.hasMoreAfter).toBe(false);
  });

  it("Given a page around a message that lies away from the loaded ones, Then the window is replaced and the newest are marked as not loaded", () => {
    const state = ready({
      messages: [message({ id: "m100", seq: 100 }), message({ id: "m101", seq: 101 })],
      hasMoreBefore: true,
    });
    const next = chatReducer(state, {
      type: "pageMerged",
      page: page([message({ id: "m4", seq: 4 }), message({ id: "m5", seq: 5 })], {
        hasMoreBefore: true,
        hasMoreAfter: true,
      }),
    });
    expect(next.messages.map((one) => one.id)).toEqual(["m4", "m5"]);
    expect(next.hasMoreAfter).toBe(true);
    expect(next.hasMoreBefore).toBe(true);
  });

  it("Given the newest messages are read again, Then the window is over", () => {
    const away = ready({ messages: [message({ id: "m4", seq: 4 })], hasMoreAfter: true });
    const next = chatReducer(away, {
      type: "loaded",
      state: chatState(),
      page: page([message({ id: "m100", seq: 100 })], { hasMoreBefore: true }),
    });
    expect(next.hasMoreAfter).toBe(false);
    expect(next.messages.map((one) => one.id)).toEqual(["m100"]);
  });

  it("Given an older page, Then it goes above the loaded messages and says whether more exist", () => {
    const state = ready({ messages: [message({ id: "m60", seq: 60 })], hasMoreBefore: true });
    const next = chatReducer(state, {
      type: "olderLoaded",
      page: page([message({ id: "m10", seq: 10 }), message({ id: "m11", seq: 11 })], {
        hasMoreBefore: false,
      }),
    });
    expect(next.messages.map((one) => one.id)).toEqual(["m10", "m11", "m60"]);
    expect(next.hasMoreBefore).toBe(false);
  });

  it("Given an older page that repeats a message already shown, Then it is not shown twice", () => {
    const state = ready({ messages: [message({ id: "m60", seq: 60 })], hasMoreBefore: true });
    const next = chatReducer(state, {
      type: "olderLoaded",
      page: page([message({ id: "m60", seq: 60 })], { hasMoreBefore: true }),
    });
    expect(next.messages).toHaveLength(1);
  });

  it("Given a rotation event, Then the line keeps when it happened and whether a summary came with it", () => {
    const withSummary = apply(ready(), { ...event(9, { type: "context.rotated", summaryAt: 5 }), at: 700 });
    expect(withSummary.quiet.at(-1)).toMatchObject({
      kind: "rotated",
      at: 700,
      summaryAt: 5,
      code: "context_summarized",
    });
    const fresh = apply(ready(), { ...event(9, { type: "context.rotated", summaryAt: null }), at: 800 });
    expect(fresh.quiet.at(-1)).toMatchObject({
      kind: "rotated",
      at: 800,
      summaryAt: null,
      code: "context_rotated",
    });
  });

  it("Given the state, Then the summary facts and the context use come from it", () => {
    const state = chatState({ summary: { at: 5, edited: true }, contextPercent: 42 });
    const next = chatReducer(ready(), { type: "stateRefreshed", state });
    expect(next.summary).toEqual({ at: 5, edited: true });
    expect(next.contextPercent).toBe(42);
  });
});

describe("chat state: late and missing events (review findings)", () => {
  const started = (...more: ChatSseData[]) =>
    apply(ready(), event(1, { type: "turn.started", turnId: "t1" }), ...more);

  it("Given a turn finished, When a late delta or snapshot of that turn arrives, Then the live bubble does not come back", () => {
    const state = started(
      event(2, { type: "assistant.delta", turnId: "t1", offset: 0, text: "Answer" }),
      event(3, {
        type: "assistant.message",
        turnId: "t1",
        message: message({ id: "m2", seq: 2, text: "Answer", turnId: "t1" }),
      }),
      event(4, { type: "turn.finished", turnId: "t1", durationMs: 10 }),
    );
    expect(state.turns.t1?.live).toBeNull();
    const late = apply(
      state,
      event(4, { type: "assistant.delta", turnId: "t1", offset: 0, text: "Answer" }),
      event(4, { type: "assistant.snapshot", turnId: "t1", text: "Answer" }),
    );
    expect(late.turns.t1?.live).toBeNull();
    expect(timelineOf(late).filter((item) => item.kind === "live")).toEqual([]);
  });

  it("Given a turn finished with text still on screen, Then ending it clears the text (the message is the truth)", () => {
    const state = started(
      event(2, { type: "assistant.delta", turnId: "t1", offset: 0, text: "Half" }),
      event(3, { type: "turn.finished", turnId: "t1", durationMs: 10 }),
    );
    expect(state.turns.t1).toMatchObject({ live: null, ended: "finished" });
  });

  it("Given a turn failed, When a late delta arrives, Then the interrupted text is not changed", () => {
    const state = started(
      event(2, { type: "assistant.delta", turnId: "t1", offset: 0, text: "Half" }),
      event(3, { type: "turn.failed", turnId: "t1", reason: "cancelled" }),
      event(3, { type: "assistant.delta", turnId: "t1", offset: 4, text: " more" }),
    );
    expect(state.turns.t1?.live).toBe("Half");
  });

  it("Given a delta whose offset is past the text on screen, Then it is not glued on, a hole is flagged and a snapshot heals it", () => {
    let state = started(event(2, { type: "assistant.delta", turnId: "t1", offset: 0, text: "Hello" }));
    state = apply(state, event(2, { type: "assistant.delta", turnId: "t1", offset: 9, text: "tail" }));
    expect(state.turns.t1).toMatchObject({ live: "Hello", gap: true });
    expect(state.gaps).toBe(1);
    // Until the snapshot, further deltas are held back and the hole is flagged only once.
    state = apply(state, event(2, { type: "assistant.delta", turnId: "t1", offset: 13, text: "more" }));
    expect(state.turns.t1?.live).toBe("Hello");
    expect(state.gaps).toBe(1);
    state = apply(state, event(2, { type: "assistant.snapshot", turnId: "t1", text: "Hello world tail" }));
    expect(state.turns.t1).toMatchObject({ live: "Hello world tail", gap: false });
    state = apply(state, event(2, { type: "assistant.delta", turnId: "t1", offset: 16, text: "!" }));
    expect(state.turns.t1?.live).toBe("Hello world tail!");
  });

  it("Given text with accents and emoji, Then offsets count UTF-16 units, as the assistant counts them", () => {
    const first = "Olá, mundo 🌍";
    const state = started(
      event(2, { type: "assistant.delta", turnId: "t1", offset: 0, text: first }),
      event(2, { type: "assistant.delta", turnId: "t1", offset: first.length, text: " ok" }),
    );
    expect(state.turns.t1?.live).toBe(`${first} ok`);
    expect(state.gaps).toBe(0);
  });

  it("Given a transcript for a message that is not loaded, Then it is kept for when the message shows up", () => {
    const base = ready({ messages: [message({ id: "m9", seq: 9 })] });
    const state = apply(
      base,
      event(1, { type: "message.updated", messageId: "m2", fields: { transcript: "the words said" } }),
    );
    expect(state.transcripts.m2).toBe("the words said");
    expect(state.messages.map((m) => m.id)).toEqual(["m9"]);
    const older = chatReducer(state, {
      type: "olderLoaded",
      page: page([message({ id: "m2", seq: 2 })], { hasMoreBefore: false }),
    });
    expect(older.messages.map((m) => m.id)).toEqual(["m2", "m9"]);
    expect(older.transcripts.m2).toBe("the words said");
  });

  const manyMessages = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, index) =>
      message({ id: `m${from + index}`, seq: from + index }),
    );

  it("Given a re-read after a break reaches the older pages already on screen, Then they stay and the way back up is kept", () => {
    const state = ready({ messages: manyMessages(1, 60), hasMoreBefore: true });
    const next = chatReducer(state, {
      type: "loaded",
      state: chatState({ lastEventId: 9 }),
      page: page(manyMessages(31, 70), { hasMoreBefore: true }),
      keepOlder: true,
    });
    expect(next.messages.map((m) => m.seq)).toEqual(Array.from({ length: 70 }, (_, index) => index + 1));
    expect(next.hasMoreBefore).toBe(true);
  });

  it("Given a re-read after a break whose page does not reach what is on screen, Then the page alone is shown", () => {
    const state = ready({ messages: manyMessages(1, 10), hasMoreBefore: true });
    const next = chatReducer(state, {
      type: "loaded",
      state: chatState({ lastEventId: 9 }),
      page: page(manyMessages(61, 110), { hasMoreBefore: true }),
      keepOlder: true,
    });
    expect(next.messages.map((m) => m.seq)).toEqual(Array.from({ length: 50 }, (_, index) => index + 61));
  });

  it("Given a plain re-read (not after a break), Then the page replaces the older messages as before", () => {
    const state = ready({ messages: manyMessages(1, 60), hasMoreBefore: true });
    const next = chatReducer(state, {
      type: "loaded",
      state: chatState({ lastEventId: 9 }),
      page: page(manyMessages(31, 70), { hasMoreBefore: true }),
    });
    expect(next.messages.map((m) => m.seq)[0]).toBe(31);
  });
});
