/**
 * A fake assistant for the chat: a real HTTP server on a temporary unix socket that speaks the daemon's protocol, the
 * `POST /rpc/chat*` control calls and the `GET /stream/chat-events` NDJSON stream. It keeps a journal with ids, replays
 * it after an id, sends a snapshot of the running turn, pings, and answers each call from the contract schemas. Nothing
 * is mocked on the panel's side: the panel talks to it exactly as it talks to the daemon.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHAT_RPC,
  CHAT_RPC_INPUT_SCHEMAS,
  type ChatEvent,
  type ChatEventBody,
  type ChatMessage,
  type ChatSendInput,
  type ChatStateOutput,
  chatEventSchema,
  chatMessageSchema,
  type FileRef,
  type PendingGate,
} from "@wa-agent/contracts";

export const VALID_GATE_CODE = "246810";
/** The link token the fake signs, and the ones it treats as expired or forged. */
export const LINK_TOKEN = "link-token-ok";
export const EXPIRED_TOKEN = "link-token-expired";
/** A file part that starts with these bytes is an executable: the fake refuses it by content, as the assistant does. */
export const EXECUTABLE_HEAD = Buffer.from("MZ");
const NOW = 1_700_000_000_000;
const ACTOR_HEADER = "x-wa-actor";

export interface Refusal {
  status: number;
  code: string;
  reason: string;
  message: string;
  extra?: Record<string, unknown>;
}

export interface RecordedCall {
  method: string;
  input: unknown;
  actor: string | undefined;
}

export interface RecordedStream {
  after: number | null;
  actor: string | undefined;
}

export interface FakeChatOptions {
  /** Seconds between pings, in ms (default 15 000, tests use a short one). */
  pingMs?: number;
}

function envelope(refusal: Refusal) {
  return {
    ok: false,
    error: {
      code: refusal.code,
      message: refusal.message,
      details: { reason: refusal.reason, ...refusal.extra },
    },
  };
}

export class FakeChatAssistant {
  socketPath = "";
  /** False answers every call and the stream with `channel_disabled`. */
  enabled = true;
  readonly calls: RecordedCall[] = [];
  readonly streamRequests: RecordedStream[] = [];
  readonly journal: ChatEvent[] = [];
  readonly messages: ChatMessage[] = [];
  /** Open tab counts the panel reported, in order. */
  readonly presence: number[] = [];
  readonly approvals = new Map<string, "pending" | "approved" | "rejected">();
  gate = { id: "gate-1", attemptsLeft: 3 };
  /** The code request the state reports while it waits (set by a test that asks for a code). */
  pendingGate: PendingGate | null = null;
  /** A scripted refusal for every call of a method, until it is removed. */
  readonly refusals = new Map<string, Refusal>();
  /** The turn running now (the snapshot a new stream gets). */
  running: { turnId: string; text: string } | null = null;
  /** Number of turns started by a `chatSend` that was not a duplicate. */
  turnsStarted = 0;
  /** Files the fake holds (the bytes the panel streamed to it), by id. */
  readonly files = new Map<string, { ref: FileRef; bytes: Buffer }>();
  /** What the uploads sent: name and size, and whether the body had ended when the fake answered. */
  readonly uploads: { name: string; size: number }[] = [];
  /** Refuse an upload once this many bytes arrived (the fake answers without reading the rest). */
  uploadLimitBytes: number | null = null;
  /** Message ids pinned, oldest first. */
  readonly pinned: string[] = [];
  private readonly pingMs: number;
  private server: Server | null = null;
  private dir = "";
  private readonly streams = new Set<ServerResponse>();
  private readonly sockets = new Set<Socket>();
  private lastId = 0;

  constructor(options: FakeChatOptions = {}) {
    this.pingMs = options.pingMs ?? 15_000;
  }

  static async start(options: FakeChatOptions = {}): Promise<FakeChatAssistant> {
    const assistant = new FakeChatAssistant(options);
    await assistant.listen();
    return assistant;
  }

  get lastEventId(): number {
    return this.lastId;
  }

  get openStreams(): number {
    return this.streams.size;
  }

  private async listen(): Promise<void> {
    this.dir = await mkdtemp(join(tmpdir(), "wc-"));
    this.socketPath = join(this.dir, "d.sock");
    this.server = createServer((req, res) => {
      this.handle(req, res).catch(() => res.destroy());
    });
    this.server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    });
    await new Promise<void>((resolve) => this.server?.listen(this.socketPath, resolve));
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
    await rm(this.dir, { recursive: true, force: true });
  }

  /** Cuts every open event stream, as a network drop or a daemon restart would. */
  dropStreams(): void {
    for (const stream of this.streams) stream.destroy();
    this.streams.clear();
  }

  /** Stops answering (the daemon is down): the listener closes and every connection is cut. */
  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
    this.server = null;
    this.streams.clear();
  }

  /** Starts answering again on the same socket (the daemon is back). */
  async restart(): Promise<void> {
    this.server = createServer((req, res) => {
      this.handle(req, res).catch(() => res.destroy());
    });
    this.server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    });
    await new Promise<void>((resolve) => this.server?.listen(this.socketPath, resolve));
  }

  /** Stores an event with the next id and writes it to every open stream. */
  publish<T extends ChatEvent["type"]>(body: ChatEventBody<T>): ChatEvent {
    this.lastId += 1;
    const event = chatEventSchema.parse({
      ...body,
      id: this.lastId,
      at: NOW + this.lastId,
      conversationId: "web",
    });
    this.journal.push(event);
    this.write(event);
    return event;
  }

  /** A text delta: not stored, and it carries the id of the last stored event. */
  delta(turnId: string, text: string): ChatEvent {
    const offset = this.running?.text.length ?? 0;
    this.running = { turnId, text: (this.running?.text ?? "") + text };
    const event = chatEventSchema.parse({
      type: "assistant.delta",
      id: this.lastId,
      at: NOW,
      conversationId: "web",
      turnId,
      offset,
      text,
    });
    this.write(event);
    return event;
  }

  /** Writes a line the panel does not know, between two events. */
  writeRaw(line: string): void {
    for (const stream of this.streams) stream.write(`${line}\n`);
  }

  ownerMessage(input: ChatSendInput): ChatMessage {
    const seq = this.messages.length + 1;
    const message = chatMessageSchema.parse({
      id: `msg-${seq}`,
      seq,
      role: "owner",
      text: input.text,
      replyTo: null,
      pinnedAt: null,
      subjectId: input.subjectId ?? null,
      clientId: input.clientId,
      turnId: null,
      cards: [],
      attachments: [],
      pendingRefs: input.pendingRefs ?? [],
      at: NOW + seq,
    });
    this.messages.push(message);
    return message;
  }

  /** A message of the assistant: kept in the history and published, as the daemon does when it answers. */
  say(text: string, options: { turnId?: string | null; cards?: ChatMessage["cards"] } = {}): ChatMessage {
    const seq = this.messages.length + 1;
    const message = chatMessageSchema.parse({
      id: `msg-${seq}`,
      seq,
      role: "assistant",
      text,
      replyTo: null,
      pinnedAt: null,
      subjectId: null,
      clientId: null,
      turnId: options.turnId ?? null,
      cards: options.cards ?? [],
      attachments: [],
      pendingRefs: [],
      at: NOW + seq,
    });
    this.messages.push(message);
    this.publish({ type: "assistant.message", turnId: message.turnId ?? "turn-0", message });
    return message;
  }

  /** The `chatState` answer the fake gives. */
  state(): ChatStateOutput {
    const pending = [...this.approvals.entries()].filter(([, state]) => state === "pending");
    return {
      lastEventId: this.lastId,
      status: this.running === null ? "ready" : "working",
      queuePosition: null,
      turnId: this.running?.turnId ?? null,
      pins: [],
      pendingApprovals: pending.map(([approvalId]) => ({
        approvalId,
        summary: "Send the quote",
        destination: "Ana",
        expiresAt: NOW + 600_000,
        messageId: "msg-1",
      })),
      pendingGate: this.pendingGate,
      contextPercent: null,
      summary: null,
      resetAt: null,
    };
  }

  private write(event: ChatEvent): void {
    const line = `${JSON.stringify(event)}\n`;
    for (const stream of this.streams) stream.write(line);
  }

  /** `PUT /stream/chat-files` and `GET /stream/chat-files/<id>`, as the daemon answers them. */
  private async blob(req: IncomingMessage, res: ServerResponse, url: URL, actor: string | undefined) {
    this.calls.push({
      method: `${req.method} ${url.pathname}`,
      input: Object.fromEntries(url.searchParams),
      actor,
    });
    if (actor !== "cli") {
      return this.refuse(res, {
        status: 403,
        code: "POLICY_DENIED",
        reason: "actor_not_allowed",
        message: "no",
      });
    }
    if (req.method === "PUT") return this.upload(req, res, url);
    const id = decodeURIComponent(url.pathname.slice("/stream/chat-files/".length));
    return this.download(req, res, url, id);
  }

  private async upload(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const name = url.searchParams.get("name") ?? "file";
    const chunks: Buffer[] = [];
    let size = 0;
    let refused = false;
    // Like the daemon: a refusal before the end of the body does not stop reading, so the sender can finish and read it.
    await new Promise<void>((resolve) => {
      req.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (refused) return;
        chunks.push(chunk);
        if (this.uploadLimitBytes !== null && size > this.uploadLimitBytes) {
          refused = true;
          this.refuse(res, {
            status: 413,
            code: "POLICY_DENIED",
            reason: "file_too_large",
            message: "too large",
          });
        }
      });
      req.on("end", resolve);
      req.on("close", resolve);
      req.on("error", resolve);
    });
    if (refused) return;
    const bytes = Buffer.concat(chunks);
    this.uploads.push({ name, size: bytes.length });
    if (bytes.subarray(0, 2).equals(EXECUTABLE_HEAD)) {
      return this.refuse(res, {
        status: 415,
        code: "POLICY_DENIED",
        reason: "unsupported_type",
        message: "not an accepted type",
      });
    }
    const id = `file-${this.files.size + 1}`;
    const ref: FileRef = {
      id,
      hash: "a".repeat(64),
      name,
      mime: "application/pdf",
      size: bytes.length,
      kind: "document",
      origin: "owner",
      available: true,
    };
    this.files.set(id, { ref, bytes });
    this.send(res, 200, { ok: true, data: { file: ref } });
  }

  private download(req: IncomingMessage, res: ServerResponse, url: URL, id: string): void {
    const token = url.searchParams.get("token");
    if (token !== null && token !== LINK_TOKEN) {
      this.refuse(res, {
        status: token === EXPIRED_TOKEN ? 410 : 403,
        code: "POLICY_DENIED",
        reason: token === EXPIRED_TOKEN ? "link_expired" : "invalid_signature",
        message: "link",
      });
      return;
    }
    const held = this.files.get(id);
    if (held === undefined) {
      this.refuse(res, {
        status: 404,
        code: "NOT_FOUND",
        reason: "not_found",
        message: "no such file",
      });
      return;
    }
    const total = held.bytes.length;
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
    const headers: Record<string, string> = {
      "content-type": held.ref.mime,
      "accept-ranges": "bytes",
      "content-disposition": `${url.searchParams.get("inline") === "1" && held.ref.kind === "audio" ? "inline" : "attachment"}; filename="${held.ref.name}"`,
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    };
    if (range === null) {
      res.writeHead(200, { ...headers, "content-length": String(total) });
      res.end(held.bytes);
      return;
    }
    const start = Number(range[1]);
    const end = range[2] === "" ? total : Math.min(Number(range[2]) + 1, total);
    if (start >= total) {
      res.writeHead(416, { "content-range": `bytes */${total}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      ...headers,
      "content-length": String(end - start),
      "content-range": `bytes ${start}-${end - 1}/${total}`,
    });
    res.end(held.bytes.subarray(start, end));
  }

  private async body(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    return raw === "" ? null : JSON.parse(raw);
  }

  private send(res: ServerResponse, status: number, payload: unknown): void {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(payload));
  }

  private refuse(res: ServerResponse, refusal: Refusal): void {
    this.send(res, refusal.status, envelope(refusal));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://daemon");
    const actor = req.headers[ACTOR_HEADER] as string | undefined;
    if (url.pathname === "/stream/chat-events") {
      this.stream(req, res, url, actor);
      return;
    }
    if (url.pathname === "/stream/chat-files" || url.pathname.startsWith("/stream/chat-files/")) {
      return this.blob(req, res, url, actor);
    }
    const match = /^\/rpc\/(chat[A-Za-z]+)$/.exec(url.pathname);
    if (match?.[1] === undefined || req.method !== "POST") {
      return this.send(res, 404, {
        ok: false,
        error: { code: "NOT_FOUND", message: `No route for ${req.method} ${url.pathname}.` },
      });
    }
    const method = match[1] as keyof typeof CHAT_RPC_INPUT_SCHEMAS;
    const schema = CHAT_RPC_INPUT_SCHEMAS[method];
    const wrapped = (await this.body(req)) as { input?: unknown } | null;
    this.calls.push({ method, input: wrapped?.input, actor });
    if (schema === undefined) {
      return this.send(res, 404, {
        ok: false,
        error: { code: "NOT_FOUND", message: `Unknown RPC method "${method}".` },
      });
    }
    if (actor !== "cli") {
      return this.refuse(res, {
        status: 403,
        code: "POLICY_DENIED",
        reason: "actor_not_allowed",
        message: "not available to this actor",
      });
    }
    if (!this.enabled) return this.refuse(res, DISABLED);
    const parsed = schema.safeParse(wrapped?.input);
    if (!parsed.success) {
      return this.refuse(res, {
        status: 400,
        code: "INVALID_INPUT",
        reason: "invalid_input",
        message: "the input does not match the schema",
      });
    }
    const scripted = this.refusals.get(method);
    const outcome = scripted === undefined ? this.run(method, parsed.data) : { refusal: scripted };
    if ("refusal" in outcome) return this.refuse(res, outcome.refusal);
    this.send(res, 200, { ok: true, data: outcome.data });
  }

  private run(method: string, input: unknown): { data: unknown } | { refusal: Refusal } {
    switch (method) {
      case CHAT_RPC.send:
        return { data: this.runSend(input as ChatSendInput) };
      case CHAT_RPC.state:
        return { data: this.state() };
      case CHAT_RPC.history:
        return { data: { messages: this.messages, hasMoreBefore: false, hasMoreAfter: false } };
      case CHAT_RPC.search:
        return { data: { results: [] } };
      case CHAT_RPC.commands:
        return { data: { commands: [{ name: "new", description: "Start from scratch" }] } };
      case CHAT_RPC.cancel: {
        const cancelled = this.running !== null;
        if (this.running !== null) {
          this.publish({ type: "turn.failed", turnId: this.running.turnId, reason: "cancelled" });
          this.running = null;
        }
        return { data: { cancelled } };
      }
      case CHAT_RPC.approvalDecide:
        return this.runDecide(input as { approvalId: string; decision: "approve" | "reject" });
      case CHAT_RPC.gateSubmit:
        return this.runGate(input as { gateId: string; code: string });
      case CHAT_RPC.newConversation:
        return { data: { rotatedAt: NOW } };
      case CHAT_RPC.presence:
        this.presence.push((input as { openTabs: number }).openTabs);
        return { data: {} };
      case CHAT_RPC.pin:
      case CHAT_RPC.unpin:
        return this.runPin(method === CHAT_RPC.pin, (input as { messageId: string }).messageId);
      case CHAT_RPC.fileList:
        return {
          data: {
            files: [...this.files.values()].map(({ ref }) => ({ ...ref, createdAt: NOW, messageId: null })),
          },
        };
      case CHAT_RPC.fileLink:
        return { data: { token: LINK_TOKEN, expiresAt: NOW + 300_000 } };
      case CHAT_RPC.fileCleanup:
        return { data: { files: 0, bytes: 0 } };
      default:
        return {
          refusal: {
            status: 501,
            code: "UNSUPPORTED",
            reason: "invalid_input",
            message: "this phase is not built",
          },
        };
    }
  }

  private runPin(pin: boolean, messageId: string): { data: unknown } | { refusal: Refusal } {
    if (!this.messages.some((message) => message.id === messageId)) {
      return {
        refusal: { status: 404, code: "NOT_FOUND", reason: "message_not_found", message: "no such message" },
      };
    }
    if (pin && !this.pinned.includes(messageId)) {
      if (this.pinned.length >= 3) {
        return {
          refusal: { status: 409, code: "POLICY_DENIED", reason: "too_many_pins", message: "three pins" },
        };
      }
      this.pinned.unshift(messageId);
    }
    if (!pin && this.pinned.includes(messageId)) this.pinned.splice(this.pinned.indexOf(messageId), 1);
    const pins = this.pinned.flatMap((id) => {
      const message = this.messages.find((m) => m.id === id);
      return message === undefined
        ? []
        : [{ messageId: id, seq: message.seq, role: message.role, excerpt: message.text, pinnedAt: NOW }];
    });
    return { data: { pins } };
  }

  private runSend(input: ChatSendInput): { message: ChatMessage; duplicate: boolean } {
    const known = this.messages.find((message) => message.clientId === input.clientId);
    if (known !== undefined) return { message: known, duplicate: true };
    const message = this.ownerMessage(input);
    this.turnsStarted += 1;
    this.publish({ type: "message.accepted", message, clientId: input.clientId });
    return { message, duplicate: false };
  }

  private runDecide(input: {
    approvalId: string;
    decision: "approve" | "reject";
  }): { data: unknown } | { refusal: Refusal } {
    const state = this.approvals.get(input.approvalId);
    if (state === undefined) {
      return {
        refusal: {
          status: 404,
          code: "NOT_FOUND",
          reason: "not_found",
          message: "no such approval",
        },
      };
    }
    if (state !== "pending") {
      return {
        refusal: {
          status: 409,
          code: "POLICY_DENIED",
          reason: "already_resolved",
          message: "already decided",
        },
      };
    }
    const next = input.decision === "approve" ? "approved" : "rejected";
    this.approvals.set(input.approvalId, next);
    this.publish({ type: "approval.resolved", approvalId: input.approvalId, decision: next, via: "web" });
    return { data: { state: next } };
  }

  private runGate(input: { gateId: string; code: string }): { data: unknown } | { refusal: Refusal } {
    if (this.gate.attemptsLeft <= 0) {
      return {
        refusal: {
          status: 429,
          code: "RATE_LIMITED",
          reason: "gate_locked",
          message: "the gate stopped taking codes",
          extra: { limit: 3, windowSec: 600, retryAfterSec: 120 },
        },
      };
    }
    if (input.code === VALID_GATE_CODE) {
      this.pendingGate = null;
      this.publish({ type: "gate.resolved", gateId: input.gateId, result: "accepted" });
      return { data: { result: "accepted", attemptsLeft: this.gate.attemptsLeft } };
    }
    this.gate.attemptsLeft -= 1;
    return { data: { result: "rejected", attemptsLeft: this.gate.attemptsLeft } };
  }

  private stream(req: IncomingMessage, res: ServerResponse, url: URL, actor: string | undefined): void {
    const afterParam = url.searchParams.get("after");
    const after = afterParam === null ? null : Number(afterParam);
    this.streamRequests.push({ after, actor });
    if (actor !== "cli") {
      this.refuse(res, {
        status: 403,
        code: "POLICY_DENIED",
        reason: "actor_not_allowed",
        message: "not available to this actor",
      });
      return;
    }
    if (!this.enabled) {
      this.refuse(res, DISABLED);
      return;
    }
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    res.flushHeaders();
    for (const event of this.journal) {
      if (after === null || event.id > after) res.write(`${JSON.stringify(event)}\n`);
    }
    if (this.running !== null) {
      res.write(
        `${JSON.stringify({
          type: "assistant.snapshot",
          id: this.lastId,
          at: NOW,
          conversationId: "web",
          turnId: this.running.turnId,
          text: this.running.text,
        })}\n`,
      );
    }
    this.streams.add(res);
    const ping = setInterval(() => res.write(`${JSON.stringify({ type: "ping" })}\n`), this.pingMs);
    ping.unref();
    const release = (): void => {
      clearInterval(ping);
      this.streams.delete(res);
    };
    req.on("close", release);
    res.on("close", release);
  }
}

const DISABLED: Refusal = {
  status: 501,
  code: "UNSUPPORTED",
  reason: "channel_disabled",
  message: "the web channel is off",
};
