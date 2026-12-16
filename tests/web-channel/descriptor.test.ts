import { mkdtempSync, rmSync } from "node:fs";
import { type IncomingMessage, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHAT_RPC, CHAT_RPC_METHODS, CHAT_STREAM, CHAT_STREAM_ROUTES } from "@wa-agent/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDaemonServer, type DaemonServer } from "../../src/daemon/server.js";
import type { RpcTarget } from "../../src/service/ports.js";
import {
  bindWebChannel,
  RESERVED_CHAT_RPC,
  SERVED_CHAT_RPC,
  WEB_CHANNEL_ACTORS,
  webChannelModule,
} from "../../src/web-channel/descriptor.js";
import { pdfBytes, textBytes, windowsExecutableBytes } from "./file-fixtures.js";
import { type Assembled, assemble } from "./helpers.js";

let dir: string;
let server: DaemonServer | undefined;
let a: Assembled;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "wa-chat-daemon-"));
  a = assemble();
  seededMessageId = a.store.channelMessages.insert("web", {
    role: "owner",
    text: "seed",
    replyTo: null,
    subjectId: null,
    clientId: "seed",
    turnId: null,
    cards: [],
    attachments: [],
    pendingRefs: [],
    at: 1,
  }).message.id;
  seededFileId = (
    await a.files.write(
      {
        name: "note.txt",
        origin: "owner",
        conversationId: "web",
        limits: { imageBytes: 1e6, documentBytes: 1e6 },
      },
      (async function* () {
        yield textBytes("hello");
      })(),
    )
  ).id;
  bindWebChannel(a.service);
  server = createDaemonServer({
    api: {} as RpcTarget,
    socketPath: join(dir, "d.sock"),
    modules: [webChannelModule],
  });
  await server.listen();
});
afterEach(async () => {
  bindWebChannel(null);
  await server?.close();
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

interface Answer {
  status: number;
  body: {
    ok: boolean;
    data?: unknown;
    error?: { code: string; message: string; details?: Record<string, unknown> };
  };
}

function call(
  method: string,
  input: unknown,
  headers: Record<string, string> = { "x-wa-actor": "cli" },
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ input });
    const req = request(
      {
        socketPath: join(dir, "d.sock"),
        path: `/rpc/${method}`,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }),
        );
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

/** Valid input for each served method, for the tests that go through all of them. */
let seededMessageId = "";
let seededFileId = "";
const VALID_INPUT: Record<string, unknown> = {
  [CHAT_RPC.send]: { clientId: "c1", text: "hi" },
  [CHAT_RPC.history]: {},
  [CHAT_RPC.search]: { q: "hi" },
  [CHAT_RPC.state]: {},
  [CHAT_RPC.commands]: {},
  [CHAT_RPC.cancel]: {},
  [CHAT_RPC.approvalDecide]: { approvalId: "ap1", decision: "approve" },
  [CHAT_RPC.gateSubmit]: { gateId: "g1", code: "123456" },
  [CHAT_RPC.newConversation]: {},
  [CHAT_RPC.presence]: { openTabs: 1 },
  [CHAT_RPC.summaryGet]: {},
  [CHAT_RPC.summarySet]: { text: "Corrected summary" },
  [CHAT_RPC.summaryClear]: {},
  get [CHAT_RPC.pin]() {
    return { messageId: seededMessageId };
  },
  get [CHAT_RPC.unpin]() {
    return { messageId: seededMessageId };
  },
  get [CHAT_RPC.flag]() {
    return { messageId: seededMessageId, flag: "important" };
  },
  get [CHAT_RPC.unflag]() {
    return { messageId: seededMessageId, flag: "important" };
  },
  [CHAT_RPC.flagged]: { flag: "important" },
  [CHAT_RPC.fileList]: { direction: "received" },
  get [CHAT_RPC.fileLink]() {
    return { fileId: seededFileId };
  },
  [CHAT_RPC.fileCleanup]: { olderThanDays: 30, dryRun: true },
};

describe("the route table", () => {
  it("Given the contract's methods, when comparing with the module, then each is served or reserved and none is both", () => {
    expect([...SERVED_CHAT_RPC, ...RESERVED_CHAT_RPC].sort()).toEqual([...CHAT_RPC_METHODS].sort());
    expect(SERVED_CHAT_RPC.filter((name) => RESERVED_CHAT_RPC.includes(name as never))).toEqual([]);
    expect(Object.keys(VALID_INPUT).sort()).toEqual([...SERVED_CHAT_RPC].sort());
  });

  it("Given the summary routes, when listing the reserved names, then none is left: the contract is served whole", () => {
    expect([...RESERVED_CHAT_RPC]).toEqual([]);
    expect(SERVED_CHAT_RPC).toEqual(
      expect.arrayContaining([CHAT_RPC.summaryGet, CHAT_RPC.summarySet, CHAT_RPC.summaryClear]),
    );
  });

  it("Given the module, when reading what it declares, then the chat routes list only the command-line actor and the tools are the file tool, the two quote tools and the attention tool of the assistant", () => {
    for (const [name, route] of Object.entries(webChannelModule.rpcRoutes)) {
      expect(route.actors, name).toEqual(
        ["chatSendFile", "chatGetMessage", "chatQuoteChain", "chatFlagAttention"].includes(name)
          ? ["assistant"]
          : ["cli"],
      );
    }
    expect(WEB_CHANNEL_ACTORS).toEqual(["cli"]);
    expect(webChannelModule.streamRoutes?.["chat-events"]?.actors).toEqual(["cli"]);
    expect(webChannelModule.blobRoutes?.["chat-files"]?.actors).toEqual(["cli"]);
    expect(webChannelModule.mcpTools?.map((tool) => [tool.name, tool.profiles])).toEqual([
      ["wa_chat_send_file", ["assistant"]],
      ["wa_chat_get_message", ["assistant"]],
      ["wa_chat_quote_chain", ["assistant"]],
      ["wa_chat_flag_attention", ["assistant"]],
    ]);
    expect(CHAT_STREAM_ROUTES.events.path).toBe("/stream/chat-events");
  });
});

describe("actors (AC-C-14)", () => {
  const forbidden: [string, Record<string, string>][] = [
    ["mcp", { "x-wa-actor": "mcp" }],
    ["no header (mcp, the least privileged)", {}],
    ["assistant without a run token", { "x-wa-actor": "assistant" }],
    ["assistant with a forged token", { "x-wa-actor": "assistant", "x-wa-run-token": "forged" }],
    ["session without a notice token", { "x-wa-actor": "session" }],
    ["session with a forged token", { "x-wa-actor": "session", "x-wa-notify-token": "forged" }],
  ];

  it.each(SERVED_CHAT_RPC)(
    "Given %s, when called by anyone but the command line, then it is refused before it runs",
    async (method) => {
      for (const [who, headers] of forbidden) {
        const answer = await call(method, VALID_INPUT[method], headers);
        expect(answer.status, `${method} as ${who}`).toBe(403);
        expect(answer.body.error?.code).toBe("POLICY_DENIED");
      }
      expect(a.turns.calls).toEqual([]);
      // Only the message the test seeded: a refused call wrote nothing.
      expect(a.store.channelMessages.page("web", { limit: 5 }).messages.map((m) => m.text)).toEqual(["seed"]);
    },
  );

  it.each(SERVED_CHAT_RPC)(
    "Given %s, when called by the command line with valid input, then it answers with the contract's output",
    async (method) => {
      const answer = await call(method, VALID_INPUT[method]);
      expect(answer.status).toBe(200);
      expect(answer.body.ok).toBe(true);
    },
  );
});

describe("inputs, outputs and refusals through the daemon", () => {
  it("Given a send, when it goes through the socket, then the answer is the stored message and the same clientId again is a duplicate", async () => {
    const first = await call(CHAT_RPC.send, { clientId: "k1", text: "hello" });
    expect(first.body.data).toMatchObject({
      duplicate: false,
      message: { seq: 2, text: "hello", clientId: "k1" },
    });
    const again = await call(CHAT_RPC.send, { clientId: "k1", text: "hello" });
    expect(again.body.data).toMatchObject({ duplicate: true, message: { seq: 2 } });
    expect(a.turns.submitted).toHaveLength(1);
  });

  it("Given an input with an unknown field or a bad value, when calling, then it is invalid input", async () => {
    for (const input of [
      { clientId: "k", text: "x", extra: 1 },
      { clientId: "", text: "x" },
      { clientId: "k", text: "x".repeat(8001) },
      { clientId: "k", text: "x", attachmentIds: Array.from({ length: 11 }, (_, i) => `f${i}`) },
    ]) {
      const answer = await call(CHAT_RPC.send, input);
      expect(answer.status).toBe(400);
      expect(answer.body.error?.code).toBe("INVALID_INPUT");
    }
    expect((await call(CHAT_RPC.gateSubmit, { gateId: "g", code: "12345" })).status).toBe(400);
    expect((await call(CHAT_RPC.history, { limit: 101 })).status).toBe(400);
    expect(a.turns.submitted).toEqual([]);
  });

  it("Given the channel off, when calling, then the envelope carries the reason the panel maps", async () => {
    a.config.enabled = false;
    const answer = await call(CHAT_RPC.state, {});
    expect(answer.status).toBe(403);
    expect(answer.body.error).toMatchObject({
      code: "POLICY_DENIED",
      details: { reason: "channel_disabled" },
    });
  });

  it("Given no service bound (the assistant is not running), when calling, then it is unsupported with no reason", async () => {
    bindWebChannel(null);
    const answer = await call(CHAT_RPC.state, {});
    expect(answer.status).toBe(501);
    expect(answer.body.error?.code).toBe("UNSUPPORTED");
    expect(answer.body.error?.details).toBeUndefined();
  });

  it("Given a gate refusal, when calling, then attemptsLeft travels in the details", async () => {
    const { WaError } = await import("../../src/core/types.js");
    a.turns.gateError = new WaError("POLICY_DENIED", "wrong", { reason: "gate_denied", attemptsLeft: 1 });
    const answer = await call(CHAT_RPC.gateSubmit, { gateId: "g1", code: "654321" });
    expect(answer.status).toBe(403);
    expect(answer.body.error?.details).toEqual({ reason: "gate_denied", attemptsLeft: 1 });
    expect(JSON.stringify(answer.body)).not.toContain("654321");
  });

  it("Given an output that breaks the contract, when a route answers, then it is an internal error and the bad shape never leaves", async () => {
    a.turns.pipelineState = { ...a.turns.pipelineState, status: "dancing" as never };
    const answer = await call(CHAT_RPC.state, {});
    expect(answer.status).toBe(500);
    expect(answer.body.error?.code).toBe("INTERNAL");
  });
});

// ---- the stream over the real socket -------------------------------------------------------------------

function openStream(
  query: string,
  headers: Record<string, string> = { "x-wa-actor": "cli" },
): Promise<{ res: IncomingMessage; close: () => void }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { socketPath: join(dir, "d.sock"), path: `/stream/chat-events${query}`, method: "GET", headers },
      (res) => resolve({ res, close: () => req.destroy() }),
    );
    req.on("error", reject);
    req.end();
  });
}

/** Reads NDJSON lines as they arrive. */
function lineReader(res: IncomingMessage) {
  const lines: Record<string, unknown>[] = [];
  const waiters: { count: number; resolve: () => void }[] = [];
  let buffer = "";
  res.setEncoding("utf8");
  res.on("data", (chunk: string) => {
    buffer += chunk;
    let at = buffer.indexOf("\n");
    while (at >= 0) {
      lines.push(JSON.parse(buffer.slice(0, at)) as Record<string, unknown>);
      buffer = buffer.slice(at + 1);
      at = buffer.indexOf("\n");
    }
    for (const waiter of [...waiters]) {
      if (lines.length >= waiter.count) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve();
      }
    }
  });
  return {
    lines,
    until: (count: number) =>
      lines.length >= count
        ? Promise.resolve()
        : new Promise<void>((resolve) => waiters.push({ count, resolve })),
  };
}

describe("GET /stream/chat-events (AC-C-11)", () => {
  it("Given nothing to replay, when a client connects, then the 200 headers arrive before any line", async () => {
    const { res, close } = await openStream("");
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("application/x-ndjson");
    const reader = lineReader(res);
    expect(reader.lines).toEqual([]);
    close();
  });

  it("Given stored events, when a client resumes after 1, then it gets the later ones in order, then live ones, then pings on the fake clock", async () => {
    await call(CHAT_RPC.send, { clientId: "a", text: "one" });
    await call(CHAT_RPC.send, { clientId: "b", text: "two" });
    await call(CHAT_RPC.send, { clientId: "c", text: "three" });
    const { res, close } = await openStream("?after=1");
    const reader = lineReader(res);
    await reader.until(2);
    expect(reader.lines.map((l) => l.id)).toEqual([2, 3]);
    await call(CHAT_RPC.send, { clientId: "d", text: "four" });
    await reader.until(3);
    expect(reader.lines[2]).toMatchObject({ type: "message.accepted", id: 4, conversationId: "web" });
    a.clock.advance(CHAT_STREAM.daemonPingMs);
    await reader.until(4);
    expect(reader.lines[3]).toEqual({ type: "ping" });
    close();
  });

  it("Given a turn in progress, when a client connects, then the snapshot follows the replay", async () => {
    await call(CHAT_RPC.send, { clientId: "a", text: "one" });
    a.adapter.onTurnEvent({ kind: "started", turnId: "t1" });
    a.adapter.onTurnEvent({ kind: "delta", turnId: "t1", offset: 0, text: "Thinking out loud" });
    const { res, close } = await openStream("?after=0");
    const reader = lineReader(res);
    await reader.until(3);
    expect(reader.lines.map((l) => l.type)).toEqual([
      "message.accepted",
      "turn.started",
      "assistant.snapshot",
    ]);
    expect(reader.lines[2]).toMatchObject({ id: 2, turnId: "t1", text: "Thinking out loud" });
    close();
  });

  it("Given a client that closes, when events come, then the journal no longer follows it", async () => {
    const { res, close } = await openStream("");
    lineReader(res);
    expect(a.journal.subscribers).toBe(1);
    close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(a.journal.subscribers).toBe(0);
  });

  it("Given the channel off, when a client connects, then the answer is not 200 and carries the envelope with the reason", async () => {
    a.config.enabled = false;
    const { res } = await openStream("");
    expect(res.statusCode).toBe(403);
    const chunks: Buffer[] = [];
    for await (const chunk of res) chunks.push(chunk as Buffer);
    expect(JSON.parse(Buffer.concat(chunks).toString("utf8"))).toMatchObject({
      ok: false,
      error: { details: { reason: "channel_disabled" } },
    });
  });

  it("Given a bad cursor, when a client connects, then it is invalid input", async () => {
    for (const query of ["?after=abc", "?after=-1", "?after=1&extra=2"]) {
      const { res } = await openStream(query);
      expect(res.statusCode, query).toBe(400);
      res.resume();
    }
  });

  it("Given any actor but the command line, when connecting, then it is refused", async () => {
    const callers: Record<string, string>[] = [
      {},
      { "x-wa-actor": "mcp" },
      { "x-wa-actor": "assistant", "x-wa-run-token": "x" },
    ];
    for (const headers of callers) {
      const { res } = await openStream("", headers);
      expect(res.statusCode).toBe(403);
      res.resume();
    }
    expect(a.journal.subscribers).toBe(0);
  });
});

interface RawAnswer {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

function raw(
  method: "PUT" | "GET",
  path: string,
  options: { headers?: Record<string, string>; body?: Uint8Array } = {},
): Promise<RawAnswer> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath: join(dir, "d.sock"),
        path,
        method,
        headers: {
          "x-wa-actor": "cli",
          ...(options.body ? { "content-length": options.body.length } : {}),
          ...options.headers,
        },
      },
      (res: IncomingMessage) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
        );
      },
    );
    req.on("error", reject);
    req.end(options.body);
  });
}

describe("the chat file routes through the socket (AC-C-29, 31, 34)", () => {
  const putPath = (name: string) => `/stream/chat-files?name=${encodeURIComponent(name)}&conversation=web`;

  it("Given a PDF as the body of a PUT, When it is uploaded, Then the answer is the envelope with the file reference", async () => {
    const answer = await raw("PUT", putPath("a.pdf"), { body: pdfBytes(600) });
    const json = JSON.parse(answer.body.toString("utf8")) as {
      ok: boolean;
      data: { file: { kind: string } };
    };
    expect(answer.status).toBe(200);
    expect(json.ok).toBe(true);
    expect(json.data.file.kind).toBe("document");
  });

  it("Given a renamed executable, When it is uploaded, Then the envelope says unsupported_type", async () => {
    const answer = await raw("PUT", putPath("photo.png"), { body: windowsExecutableBytes() });
    const json = JSON.parse(answer.body.toString("utf8")) as Answer["body"];
    expect(json.ok).toBe(false);
    expect(json.error?.details).toMatchObject({ reason: "unsupported_type" });
  });

  it("Given an uploaded file, When it is read with and without Range, Then the bytes, the status and the security headers are right", async () => {
    const content = textBytes("0123456789");
    const put = JSON.parse((await raw("PUT", putPath("n.txt"), { body: content })).body.toString("utf8")) as {
      data: { file: { id: string } };
    };
    const id = put.data.file.id;

    const whole = await raw("GET", `/stream/chat-files/${id}`);
    const part = await raw("GET", `/stream/chat-files/${id}`, { headers: { range: "bytes=3-6" } });

    expect(whole.status).toBe(200);
    expect(whole.body.toString()).toBe("0123456789");
    expect(whole.headers["x-content-type-options"]).toBe("nosniff");
    expect(String(whole.headers["content-disposition"])).toMatch(/^attachment;/);
    expect(part.status).toBe(206);
    expect(part.body.toString()).toBe("3456");
    expect(part.headers["content-range"]).toBe("bytes 3-6/10");
  });

  it("Given a file above the limit, When a large body is sent, Then the refusal comes as an envelope even though the sender was still sending", async () => {
    a.config.maxDocumentMb = 1;

    const answer = await raw("PUT", putPath("big.pdf"), { body: pdfBytes(5 * 1024 * 1024) });

    expect(answer.status).toBeGreaterThanOrEqual(400);
    const json = JSON.parse(answer.body.toString("utf8")) as Answer["body"];
    expect(json.error?.details).toMatchObject({ reason: "file_too_large" });
    // The route is still healthy after the early refusal.
    const next = await raw("PUT", putPath("small.pdf"), { body: pdfBytes(300) });
    expect(next.status).toBe(200);
  });

  it("Given anyone but the command line, When the blob routes are called, Then they are refused before the body is read", async () => {
    const put = await raw("PUT", putPath("a.pdf"), { body: pdfBytes(300), headers: { "x-wa-actor": "mcp" } });
    const get = await raw("GET", "/stream/chat-files/any", { headers: { "x-wa-actor": "mcp" } });
    expect(put.status).toBe(403);
    expect(get.status).toBe(403);
    // Only the file the test seeded: the refused upload stored nothing.
    expect(a.store.channelFiles.all().map((f) => f.id)).toEqual([seededFileId]);
  });

  it("Given a file that does not exist, When it is read, Then the answer is a not_found envelope", async () => {
    const answer = await raw("GET", "/stream/chat-files/ghost");
    expect(answer.status).toBe(404);
    expect(JSON.parse(answer.body.toString("utf8")).error.details.reason).toBe("not_found");
  });
});
