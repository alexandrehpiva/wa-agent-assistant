import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonRpcError, DaemonUnavailableError, SocketDaemonClient } from "../../src/daemon/index.js";
import {
  type FakeDaemonServer,
  fail,
  ok,
  startFakeDaemonServer,
  wireMessage,
} from "../helpers/ingest-fake-daemon-server.js";

const PHONE = "5511900000000";
const servers: FakeDaemonServer[] = [];

async function daemonWith(routes: Parameters<typeof startFakeDaemonServer>[0]) {
  const server = await startFakeDaemonServer(routes);
  servers.push(server);
  return server;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

describe("SocketDaemonClient: status", () => {
  it("maps the daemon status and takes the account phone as the self chat", async () => {
    // Given a daemon that reports a connected account
    const server = await daemonWith({
      status: () =>
        ok({ state: "connected", accountPhone: PHONE, accountName: "Ana", latestSeq: 42, mode: "send" }),
    });
    // When the client asks for the status
    const status = await new SocketDaemonClient({ socketPath: server.socketPath }).status();
    // Then the fields are mapped, and the call went as an owner-actor POST with an `input` body
    expect(status).toEqual({ reachable: true, state: "connected", selfChat: PHONE, latestSeq: 42 });
    expect(server.requests[0]).toMatchObject({ method: "POST", url: "/rpc/status", body: { input: {} } });
    expect(server.requests[0]?.headers["x-wa-actor"]).toBe("cli");
  });

  it("reports an unreachable daemon when the socket does not exist", async () => {
    // Given a socket path with nothing behind it
    const dir = await mkdtemp(join(tmpdir(), "wd-"));
    try {
      // When the client asks for the status
      const status = await new SocketDaemonClient({ socketPath: join(dir, "none.sock") }).status();
      // Then it answers with reachable false instead of throwing
      expect(status).toEqual({ reachable: false, state: null, selfChat: null, latestSeq: null });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("raises a typed error for the other calls when the socket does not exist", async () => {
    // Given a socket path with nothing behind it
    const dir = await mkdtemp(join(tmpdir(), "wd-"));
    try {
      // When another call is made
      const call = new SocketDaemonClient({ socketPath: join(dir, "none.sock") }).listSelfChat({
        selfChat: PHONE,
        limit: 1,
      });
      // Then it fails with DaemonUnavailableError
      await expect(call).rejects.toMatchObject({ name: "DaemonUnavailableError", reason: "socket_missing" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("raises a typed error when the connection is refused (stale socket file)", async () => {
    // Given a socket file left by a process that died
    const dir = await mkdtemp(join(tmpdir(), "wd-"));
    const socketPath = join(dir, "stale.sock");
    const child = spawn(
      process.execPath,
      [
        "-e",
        `require("node:net").createServer().listen(${JSON.stringify(socketPath)}, () => console.log("up"))`,
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    try {
      await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
      child.kill("SIGKILL");
      await new Promise((resolve) => child.once("close", resolve));
      // When the client calls it
      const call = new SocketDaemonClient({ socketPath }).listSelfChat({ selfChat: PHONE, limit: 1 });
      // Then the error is DaemonUnavailableError with the refused reason
      await expect(call).rejects.toMatchObject({ name: "DaemonUnavailableError", reason: "refused" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("raises a typed error when the daemon does not answer in time", async () => {
    // Given a daemon that never answers
    const dir = await mkdtemp(join(tmpdir(), "wd-"));
    const socketPath = join(dir, "slow.sock");
    const server = createServer(() => undefined);
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      // When a call has a short deadline
      const call = new SocketDaemonClient({ socketPath, requestTimeoutMs: 60 }).listSelfChat({
        selfChat: PHONE,
        limit: 1,
      });
      // Then it fails with the timeout reason
      await expect(call).rejects.toBeInstanceOf(DaemonUnavailableError);
      await expect(call).rejects.toMatchObject({ reason: "timeout" });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("SocketDaemonClient: reading the self chat", () => {
  it("waits for messages with the self chat, own messages included, and maps them", async () => {
    // Given a daemon with one new message
    const server = await daemonWith({
      waitForMessages: () =>
        ok({ items: [wireMessage(7, "Ana: oi", { quotedMessageId: "q1", forwarded: true })], cursor: 7 }),
    });
    // When the client long-polls
    const result = await new SocketDaemonClient({ socketPath: server.socketPath }).waitSelfChat({
      selfChat: PHONE,
      sinceSeq: 5,
      timeoutMs: 1000,
      limit: 20,
    });
    // Then the request carries the documented fields and the message is mapped to the panel type
    expect(server.requests[0]?.body).toEqual({
      input: { sinceSeq: 5, chat: PHONE, includeFromMe: true, limit: 20, timeoutMs: 1000 },
    });
    expect(result).toEqual({
      items: [
        {
          messageId: "wire-7",
          seq: 7,
          at: 1_700_000_000_007,
          kind: "text",
          text: "Ana: oi",
          quotedMessageId: "q1",
          forwarded: true,
        },
      ],
      cursor: 7,
    });
  });

  it("lists the self chat newest first and sends `before` only when given", async () => {
    // Given a daemon with a page of two messages
    const server = await daemonWith({
      listMessages: () =>
        ok({ items: [wireMessage(9, null, { kind: "voice" }), wireMessage(8, "texto")], nextCursor: "c" }),
    });
    const client = new SocketDaemonClient({ socketPath: server.socketPath });
    // When the client lists without and with `before`
    const first = await client.listSelfChat({ selfChat: PHONE, limit: 3 });
    await client.listSelfChat({ selfChat: PHONE, limit: 3, before: 123 });
    // Then the order is kept, a voice message has no text, and `before` is sent only the second time
    expect(first.map((m) => [m.seq, m.kind, m.text])).toEqual([
      [9, "voice", null],
      [8, "text", "texto"],
    ]);
    expect(server.requests[0]?.body).toEqual({ input: { chat: PHONE, limit: 3 } });
    expect(server.requests[1]?.body).toEqual({ input: { chat: PHONE, limit: 3, before: 123 } });
  });

  it("fetches the context of a message", async () => {
    // Given a daemon that returns a message and its neighbours
    const server = await daemonWith({
      getMessageContext: () => ok([wireMessage(1, "a"), wireMessage(2, "b")]),
    });
    // When the client asks for it
    const items = await new SocketDaemonClient({ socketPath: server.socketPath }).messageContext({
      selfChat: PHONE,
      messageId: "wire-1",
      before: 2,
      after: 3,
    });
    // Then the request has the fields and both messages are returned
    expect(server.requests[0]?.body).toEqual({
      input: { chat: PHONE, messageId: "wire-1", before: 2, after: 3 },
    });
    expect(items.map((m) => m.seq)).toEqual([1, 2]);
  });

  it("follows the self chat through listMessages when the daemon hides it from the long poll", async () => {
    // Given a daemon that answers the long poll with a notice and no items, and has two newer messages
    const server = await daemonWith({
      waitForMessages: () => ok({ items: [], cursor: 99, notice: "the own chat is routed" }),
      listMessages: (input) => {
        const cursor = (input as { cursor?: string }).cursor;
        return cursor === undefined
          ? ok({ items: [wireMessage(12, "c"), wireMessage(11, "b")], nextCursor: "next" })
          : ok({ items: [wireMessage(10, "a"), wireMessage(9, "z")], nextCursor: null });
      },
    });
    // When the client waits after seq 10
    const result = await new SocketDaemonClient({ socketPath: server.socketPath }).waitSelfChat({
      selfChat: PHONE,
      sinceSeq: 10,
      timeoutMs: 1000,
      limit: 50,
    });
    // Then it returns the two newer messages oldest first, with the cursor on the last one, ignoring the daemon's cursor
    expect(result.items.map((m) => m.seq)).toEqual([11, 12]);
    expect(result.cursor).toBe(12);
  });

  it("caps the routed fallback at the limit and leaves the rest for the next call", async () => {
    // Given three newer messages and a limit of two
    const server = await daemonWith({
      waitForMessages: () => ok({ items: [], cursor: 99, notice: "routed" }),
      listMessages: () =>
        ok({
          items: [wireMessage(13, "c"), wireMessage(12, "b"), wireMessage(11, "a"), wireMessage(10, "old")],
          nextCursor: null,
        }),
    });
    // When the client waits after seq 10
    const result = await new SocketDaemonClient({ socketPath: server.socketPath }).waitSelfChat({
      selfChat: PHONE,
      sinceSeq: 10,
      timeoutMs: 1000,
      limit: 2,
    });
    // Then it returns the two oldest of them and the cursor does not skip the third
    expect(result.items.map((m) => m.seq)).toEqual([11, 12]);
    expect(result.cursor).toBe(12);
  });

  it("returns an empty answer at the same cursor when the routed chat has nothing new", async () => {
    // Given a hidden self chat with nothing after seq 10
    const server = await daemonWith({
      waitForMessages: () => ok({ items: [], cursor: 99, notice: "routed" }),
      listMessages: () => ok({ items: [wireMessage(10, "old")], nextCursor: null }),
    });
    // When the client waits
    const result = await new SocketDaemonClient({
      socketPath: server.socketPath,
      routedPollMs: 5,
    }).waitSelfChat({
      selfChat: PHONE,
      sinceSeq: 10,
      timeoutMs: 1000,
      limit: 10,
    });
    // Then it comes back empty at the same cursor
    expect(result).toEqual({ items: [], cursor: 10 });
  });
});

describe("SocketDaemonClient: errors and bad answers", () => {
  it("turns an error envelope into DaemonRpcError with the code", async () => {
    // Given a daemon that refuses the call
    const server = await daemonWith({ listMessages: () => fail("POLICY_DENIED", "reading is off") });
    // When the client calls it
    const call = new SocketDaemonClient({ socketPath: server.socketPath }).listSelfChat({
      selfChat: PHONE,
      limit: 1,
    });
    // Then the error carries the code and the message
    await expect(call).rejects.toBeInstanceOf(DaemonRpcError);
    await expect(call).rejects.toMatchObject({
      code: "POLICY_DENIED",
      message: expect.stringContaining("reading is off"),
    });
  });

  it("raises a bad-response error when the answer is not JSON or has another shape", async () => {
    // Given a daemon that answers with text, and another route with the wrong shape
    const server = await daemonWith({
      listMessages: () => "not json at all",
      getMessageContext: () => ok({ nope: true }),
    });
    const client = new SocketDaemonClient({ socketPath: server.socketPath });
    // When the client calls both
    // Then both fail with the bad-response code
    await expect(client.listSelfChat({ selfChat: PHONE, limit: 1 })).rejects.toMatchObject({
      code: "BAD_RESPONSE",
    });
    await expect(
      client.messageContext({ selfChat: PHONE, messageId: "x", before: 1, after: 1 }),
    ).rejects.toMatchObject({
      code: "BAD_RESPONSE",
    });
  });

  it("lets status raise when the daemon answers with an error envelope", async () => {
    // Given a daemon whose status route fails
    const server = await daemonWith({ status: () => fail("INTERNAL", "boom") });
    // When the client asks
    // Then it is an RPC error, not "unreachable"
    await expect(new SocketDaemonClient({ socketPath: server.socketPath }).status()).rejects.toMatchObject({
      code: "INTERNAL",
    });
  });
});

describe("SocketDaemonClient: assistant topics", () => {
  it("returns id, title and status of each topic and skips malformed entries", async () => {
    // Given a daemon with raw topic rows (extra fields) and one broken row
    const server = await daemonWith({
      topicsList: () => ok([{ id: "t1", title: "Fornecedores", status: "active", summary: "x" }, { id: 5 }]),
    });
    // When the client asks
    const topics = await new SocketDaemonClient({ socketPath: server.socketPath }).assistantTopics();
    // Then only the good one is kept, with the three fields
    expect(topics).toEqual([{ id: "t1", title: "Fornecedores", status: "active" }]);
    expect(server.requests[0]?.body).toEqual({ input: {} });
  });

  it("returns an empty list when the route is missing or the daemon is down", async () => {
    // Given a daemon without the topics route, and a missing socket
    const server = await daemonWith({});
    const dir = await mkdtemp(join(tmpdir(), "wd-"));
    try {
      // When the client asks
      // Then both give an empty list
      expect(await new SocketDaemonClient({ socketPath: server.socketPath }).assistantTopics()).toEqual([]);
      expect(await new SocketDaemonClient({ socketPath: join(dir, "x.sock") }).assistantTopics()).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("SocketDaemonClient: asking the assistant", () => {
  it("reports an accepted request with its run id", async () => {
    // Given a daemon that triggers a run
    const server = await daemonWith({
      agentSimulate: () =>
        ok({ decision: { trigger: true, origin: "owner" }, messageId: "sim:1", runId: "run-1" }),
    });
    // When the client asks
    const result = await new SocketDaemonClient({ socketPath: server.socketPath }).askAssistant(
      "Reforma da cozinha: status?",
    );
    // Then it is accepted, without reason, with the run id, and the body asks the daemon not to wait for the run
    expect(result).toEqual({ accepted: true, reason: null, runId: "run-1" });
    expect(server.requests[0]?.body).toEqual({ input: { text: "Reforma da cozinha: status?", wait: false } });
  });

  it("explains in plain words why a request was not taken, in the configured language", async () => {
    // Given a daemon that ignores the request because the assistant is paused
    const server = await daemonWith({
      agentSimulate: () =>
        ok({ decision: { trigger: false, reason: "paused" }, messageId: "sim:2", runId: null }),
    });
    // When the client asks, in Portuguese and in English
    const pt = await new SocketDaemonClient({ socketPath: server.socketPath }).askAssistant("oi");
    const en = await new SocketDaemonClient({ socketPath: server.socketPath, language: "en" }).askAssistant(
      "hi",
    );
    // Then the reason is a readable sentence in each language
    expect(pt).toEqual({ accepted: false, reason: "O assistente está pausado.", runId: null });
    expect(en.reason).toBe("The assistant is paused.");
  });

  it("gives a generic sentence for a reason it does not know", async () => {
    // Given a daemon with a new reason code
    const server = await daemonWith({
      agentSimulate: () =>
        ok({ decision: { trigger: false, reason: "something_new" }, messageId: "sim:3", runId: null }),
    });
    // When the client asks
    const result = await new SocketDaemonClient({
      socketPath: server.socketPath,
      language: "en",
    }).askAssistant("hi");
    // Then the reason is still readable
    expect(result.reason).toBe("The assistant did not accept the request.");
  });
});

describe("SocketDaemonClient: turn statistics of the assistant", () => {
  it("sends the interval, and returns the turns with no text", async () => {
    // Given a daemon that answers the duty measurement route
    const turns = [{ turnId: "r1", at: 2000, channel: "phone", panelWriteCalls: 2 }];
    const server = await daemonWith({ agentTurnStats: () => ok({ turns }) });
    // When the client asks for an interval
    const answer = await new SocketDaemonClient({ socketPath: server.socketPath }).agentTurnStats({
      since: 1000,
      until: 3000,
    });
    // Then the interval went out as the input and the turns came back as they are
    expect(server.requests[0]?.body).toEqual({ input: { since: 1000, until: 3000 } });
    expect(answer).toEqual(turns);
  });

  it("rejects when the assistant has no such route, or answers a different shape, so the caller can degrade", async () => {
    // Given a daemon without the route and one that answers a wrong shape
    const missing = await daemonWith({});
    const wrong = await daemonWith({ agentTurnStats: () => ok({ turns: [{ turnId: 5 }] }) });
    // When the client asks, then both reject
    await expect(
      new SocketDaemonClient({ socketPath: missing.socketPath }).agentTurnStats({ since: 0, until: 1 }),
    ).rejects.toBeInstanceOf(Error);
    await expect(
      new SocketDaemonClient({ socketPath: wrong.socketPath }).agentTurnStats({ since: 0, until: 1 }),
    ).rejects.toBeInstanceOf(DaemonRpcError);
  });
});
