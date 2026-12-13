/** The chat client of the daemon: the RPC calls and the NDJSON event stream, against a fake assistant on a real socket. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatEvent } from "@wa-agent/contracts";
import { afterEach, describe, expect, it } from "vitest";
import type { ChatStreamHandle, ChatStreamListener } from "../../src/contracts/chat.js";
import { DaemonRpcError, DaemonUnavailableError, SocketChatClient } from "../../src/daemon/index.js";
import { FakeChatAssistant } from "../helpers/chat-fake-assistant.js";
import { waitFor } from "../helpers/chat-wait.js";

const assistants: FakeChatAssistant[] = [];
const handles: ChatStreamHandle[] = [];

async function assistant(options: ConstructorParameters<typeof FakeChatAssistant>[0] = {}) {
  const started = await FakeChatAssistant.start(options);
  assistants.push(started);
  return started;
}

afterEach(async () => {
  for (const handle of handles.splice(0)) handle.close();
  await Promise.all(assistants.splice(0).map((a) => a.close()));
});

/** A listener that records what the stream does, in order. */
function recorder() {
  const seen: { opened: boolean; events: ChatEvent[]; ended: Error | null | undefined } = {
    opened: false,
    events: [],
    ended: undefined,
  };
  const listener: ChatStreamListener = {
    onOpen: () => {
      seen.opened = true;
    },
    onEvent: (event) => seen.events.push(event),
    onEnd: (error) => {
      seen.ended = error;
    },
  };
  return { seen, listener };
}

describe("SocketChatClient: control calls", () => {
  it("Given a message, When it is sent, Then the call goes as the cli actor and the answer is read against the contract", async () => {
    // Given an assistant that accepts messages
    const fake = await assistant();
    const client = new SocketChatClient({ socketPath: fake.socketPath });
    // When the panel sends one with a pending reference
    const sent = await client.send({
      clientId: "c1",
      text: "Which quote?",
      pendingRefs: [{ eventId: "e1", title: "Answer Ana", titleVerified: true }],
    });
    // Then the message comes back parsed, and the call carried the input as is, from the command-line actor
    expect(sent.duplicate).toBe(false);
    expect(sent.message).toMatchObject({ text: "Which quote?", clientId: "c1" });
    expect(fake.calls[0]).toEqual({
      method: "chatSend",
      actor: "cli",
      input: {
        clientId: "c1",
        text: "Which quote?",
        pendingRefs: [{ eventId: "e1", title: "Answer Ana", titleVerified: true }],
      },
    });
  });

  it("Given each control method, When it is called, Then it reaches its own route with its own input", async () => {
    // Given an assistant with a pending approval and a gate
    const fake = await assistant();
    fake.approvals.set("a1", "pending");
    const client = new SocketChatClient({ socketPath: fake.socketPath });
    // When every method is called once
    await client.history({ limit: 10 });
    await client.search({ q: "quote" });
    expect((await client.state()).lastEventId).toBe(0);
    expect((await client.commands()).commands).toHaveLength(1);
    expect(await client.cancel()).toEqual({ cancelled: false });
    expect(await client.decideApproval({ approvalId: "a1", decision: "approve" })).toEqual({
      state: "approved",
    });
    expect(await client.submitGateCode({ gateId: "gate-1", code: "000000" })).toEqual({
      result: "rejected",
      attemptsLeft: 2,
    });
    expect((await client.newConversation()).rotatedAt).toBeGreaterThan(0);
    await client.presence(2);
    // Then each went to its route and the fake recorded the open tab count
    expect(fake.calls.map((call) => call.method)).toEqual([
      "chatHistory",
      "chatSearch",
      "chatState",
      "chatCommands",
      "chatCancel",
      "chatApprovalDecide",
      "chatGateSubmit",
      "chatNewConversation",
      "chatPresence",
    ]);
    expect(fake.presence).toEqual([2]);
  });

  it("Given a refusal with a reason, When the call is made, Then the error carries the code and the reason", async () => {
    // Given an assistant whose web channel is off
    const fake = await assistant();
    fake.enabled = false;
    const client = new SocketChatClient({ socketPath: fake.socketPath });
    // When the panel calls it
    const failure = await client.state().catch((error: unknown) => error);
    // Then the refusal is a DaemonRpcError whose details say why
    expect(failure).toBeInstanceOf(DaemonRpcError);
    expect((failure as DaemonRpcError).code).toBe("UNSUPPORTED");
    expect((failure as DaemonRpcError).details.reason).toBe("channel_disabled");
  });

  it("Given a socket with nothing behind it, When a call is made, Then it fails as unavailable", async () => {
    // Given a path with no daemon
    const dir = await mkdtemp(join(tmpdir(), "wc-none-"));
    try {
      // When the panel calls
      const failure = await new SocketChatClient({ socketPath: join(dir, "none.sock") })
        .state()
        .catch((error: unknown) => error);
      // Then it is the typed unavailable error
      expect(failure).toBeInstanceOf(DaemonUnavailableError);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("Given an answer that does not fit the contract, When it is read, Then it fails as a bad response", async () => {
    // Given an assistant that answers the state with something else
    const fake = await assistant();
    const original = fake.state.bind(fake);
    fake.state = () => ({ ...original(), lastEventId: "many" as unknown as number });
    const client = new SocketChatClient({ socketPath: fake.socketPath });
    // When the panel asks
    const failure = await client.state().catch((error: unknown) => error);
    // Then it is a DaemonRpcError, not a half-read object
    expect(failure).toBeInstanceOf(DaemonRpcError);
  });
});

describe("SocketChatClient: event stream", () => {
  it("Given a journal, When the stream opens after an id, Then the later events come in order and the live ones follow", async () => {
    // Given an assistant whose journal holds three events
    const fake = await assistant();
    fake.publish({ type: "turn.started", turnId: "t1" });
    fake.publish({
      type: "tool.started",
      turnId: "t1",
      toolCallId: "k1",
      tool: "wa_panel_events",
      label: "Reading",
    });
    fake.publish({ type: "tool.finished", turnId: "t1", toolCallId: "k1", ok: true, durationMs: 40 });
    const client = new SocketChatClient({ socketPath: fake.socketPath });
    const { seen, listener } = recorder();
    // When the stream opens after the first id
    handles.push(client.openEventStream(1, listener));
    await waitFor(() => seen.events.length === 2);
    fake.publish({ type: "turn.finished", turnId: "t1", durationMs: 900 });
    await waitFor(() => seen.events.length === 3);
    // Then it replayed the ones after id 1, then the live one, and the request was a cli GET with the after query
    expect(seen.opened).toBe(true);
    expect(seen.events.map((event) => event.type)).toEqual([
      "tool.started",
      "tool.finished",
      "turn.finished",
    ]);
    expect(fake.streamRequests).toEqual([{ after: 1, actor: "cli" }]);
  });

  it("Given lines cut in the middle, pings and a line it does not know, When read, Then only whole known events are delivered", async () => {
    // Given an assistant with a fast ping
    const fake = await assistant({ pingMs: 20 });
    const client = new SocketChatClient({ socketPath: fake.socketPath });
    const { seen, listener } = recorder();
    handles.push(client.openEventStream(null, listener));
    await waitFor(() => fake.openStreams === 1);
    // When an unknown type, broken JSON and a real event arrive (one in two writes)
    fake.writeRaw(JSON.stringify({ type: "reaction.added", id: 9, at: 1, conversationId: "web" }));
    fake.writeRaw("{not json");
    const event = fake.publish({ type: "turn.started", turnId: "t1" });
    await waitFor(() => seen.events.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 60));
    // Then the panel got just the real one, and the pings did not reach the listener
    expect(seen.events).toEqual([event]);
    expect(seen.ended).toBeUndefined();
  });

  it("Given a web channel that is off, When the stream is asked for, Then it ends with the refusal and its reason", async () => {
    // Given an assistant with the channel off
    const fake = await assistant();
    fake.enabled = false;
    const { seen, listener } = recorder();
    // When the stream opens
    handles.push(new SocketChatClient({ socketPath: fake.socketPath }).openEventStream(null, listener));
    await waitFor(() => seen.ended !== undefined);
    // Then it never opened and ended with the daemon's error
    expect(seen.opened).toBe(false);
    expect((seen.ended as DaemonRpcError).details.reason).toBe("channel_disabled");
  });

  it("Given an open stream, When the connection is cut, Then it ends with an unavailable error", async () => {
    // Given an open stream
    const fake = await assistant();
    const { seen, listener } = recorder();
    handles.push(new SocketChatClient({ socketPath: fake.socketPath }).openEventStream(null, listener));
    await waitFor(() => seen.opened && fake.openStreams === 1);
    // When the assistant drops it
    fake.dropStreams();
    await waitFor(() => seen.ended !== undefined);
    // Then the listener is told once, with an unavailable error
    expect(seen.ended).toBeInstanceOf(DaemonUnavailableError);
  });

  it("Given an assistant that goes quiet, When nothing arrives for the idle time, Then the stream ends as a timeout", async () => {
    // Given an assistant that pings every minute and a client that waits 80 ms
    const fake = await assistant({ pingMs: 60_000 });
    const { seen, listener } = recorder();
    handles.push(
      new SocketChatClient({ socketPath: fake.socketPath, streamIdleMs: 80 }).openEventStream(null, listener),
    );
    // When the silence passes the idle time
    await waitFor(() => seen.ended !== undefined);
    // Then the stream is declared dead
    expect(seen.ended).toBeInstanceOf(DaemonUnavailableError);
    expect((seen.ended as DaemonUnavailableError).reason).toBe("timeout");
  });

  it("Given an open stream, When the caller closes it, Then the listener is not told and the assistant sees it go", async () => {
    // Given an open stream
    const fake = await assistant();
    const { seen, listener } = recorder();
    const handle = new SocketChatClient({ socketPath: fake.socketPath }).openEventStream(null, listener);
    await waitFor(() => fake.openStreams === 1);
    // When the caller closes it
    handle.close();
    await waitFor(() => fake.openStreams === 0);
    // Then no end was reported
    expect(seen.ended).toBeUndefined();
  });
});
