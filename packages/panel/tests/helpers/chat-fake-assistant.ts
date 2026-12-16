/**
 * A fake assistant for the chat: a real HTTP server on a temporary unix socket that speaks the daemon's protocol, the
 * `POST /rpc/chat*` control calls and the `GET /stream/chat-events` NDJSON stream. It keeps a journal with ids, replays
 * it after an id, sends a snapshot of the running turn, pings, and answers each call from the contract schemas. Nothing
 * is mocked on the panel's side: the panel talks to it exactly as it talks to the daemon.
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHAT_FLAGS,
  CHAT_RPC,
  CHAT_RPC_INPUT_SCHEMAS,
  type ChatEvent,
  type ChatEventBody,
  type ChatFileEntry,
  type ChatFlag,
  type ChatMessage,
  type ChatPin,
  type ChatSearchResult,
  type ChatSendInput,
  type ChatStateOutput,
  type ChatSummary,
  chatEventSchema,
  chatMessageSchema,
  type FileRef,
  fileRefSchema,
  OWNER_REQUEST_RPC,
  OWNER_REQUEST_RPC_INPUT_SCHEMAS,
  type OwnerRequestDecideInput,
  type OwnerRequestDetail,
  type PendingGate,
} from "@wa-agent/contracts";
import type { z } from "zod";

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

/** A file the fake keeps for the chat: what the daemon's file store holds. */
export interface StoredFile {
  ref: FileRef;
  bytes: Buffer;
  createdAt: number;
  messageId: string | null;
}

/** Why the fake refused an upload: the `details.reason` of the daemon, with the status it answers. */
const UPLOAD_REFUSALS = {
  unsupported_type: 415,
  file_too_large: 413,
  quota_exceeded: 507,
} as const;

/** The kind of file a content type is, or `null` when the chat does not take it. */
function kindOf(mime: string): FileRef["kind"] | null {
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("audio/")) return "audio";
  if (
    mime === "application/pdf" ||
    mime.startsWith("text/") ||
    mime.startsWith("application/vnd.openxmlformats-officedocument.")
  ) {
    return "document";
  }
  return null;
}

/**
 * The content type the assistant finds from the first bytes of an upload (the type the browser declares is ignored):
 * the formats the tests use, plain text, and `application/octet-stream` for anything else, which the chat refuses.
 */
function detectMime(bytes: Buffer): string {
  const starts = (...signature: number[]): boolean => signature.every((byte, at) => bytes[at] === byte);
  if (starts(0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (starts(0x25, 0x50, 0x44, 0x46)) return "application/pdf";
  if (starts(0x4f, 0x67, 0x67, 0x53)) return "audio/ogg";
  if (starts(0x1a, 0x45, 0xdf, 0xa3)) return "audio/webm";
  if (bytes.subarray(4, 8).toString("latin1") === "ftyp") return "audio/mp4";
  const head = bytes.subarray(0, 512);
  const isText = !head.includes(0) && !bytes.subarray(0, 2).equals(EXECUTABLE_HEAD);
  return isText ? "text/plain" : "application/octet-stream";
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
  /** A misbehaving assistant: serves any file inline when asked (the panel must not trust it). */
  inlineAnything = false;
  readonly streamRequests: RecordedStream[] = [];
  readonly journal: ChatEvent[] = [];
  readonly messages: ChatMessage[] = [];
  /** Open tab counts the panel reported, in order. */
  readonly presence: number[] = [];
  readonly approvals = new Map<string, "pending" | "approved" | "rejected">();
  gate = { id: "gate-1", attemptsLeft: 3 };
  /** The code request the state reports while it waits (set by a test that asks for a code). */
  pendingGate: PendingGate | null = null;
  /** The requests the daemon holds for the owner, by key (what `ownerRequestDetail` reads and `ownerRequestDecide` decides). */
  readonly ownerRequests = new Map<string, OwnerRequestDetail>();
  /** The decisions taken, in order (never the code: what the fake keeps of a decision is the key and the verdict). */
  readonly decisions: { key: string; decision: "approve" | "deny" }[] = [];
  /** Wrong codes the next decisions still tolerate before the gate locks, and the code the fake accepts. */
  ownerGate = { attemptsLeft: 3, code: VALID_GATE_CODE };
  /** A scripted refusal for every call of a method, until it is removed. */
  readonly refusals = new Map<string, Refusal>();
  /** The turn running now (the snapshot a new stream gets). */
  running: { turnId: string; text: string } | null = null;
  /** Number of turns started by a `chatSend` that was not a duplicate. */
  turnsStarted = 0;
  /** The files of the chat, by id (the daemon's file store): what an upload stored and what a test seeded. */
  readonly files = new Map<string, StoredFile>();
  /** What the uploads sent: name and size (only the ones that were stored). */
  readonly uploads: { name: string; size: number }[] = [];
  /** Refuse an upload once this many bytes arrived (the fake answers without reading the rest). */
  uploadLimitBytes: number | null = null;
  /** When set, every upload is refused with `quota_exceeded`. */
  quotaFull = false;
  /** The pinned messages, newest pin first (as the assistant lists them). */
  pins: ChatPin[] = [];
  /** The newest page of history holds this many messages (a test makes it small to have older messages to fetch). */
  pageSize = 100;
  /** The continuity summary the conversation has (a rotation writes it; the owner may edit or delete it). */
  summary: ChatSummary | null = null;
  /** The context use the state reports, or `null` for "not reported". */
  contextPercent: number | null = null;
  /** The text a voice note gets as its transcript (`message.updated`), after a short wait; `null` sends none. */
  transcript: string | null = "Transcrição de teste do áudio.";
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
    const quoteIds = [...(input.replyToIds ?? []), ...(input.replyToId ? [input.replyToId] : [])];
    const originals = quoteIds
      .map((id) => this.messages.find((known) => known.id === id))
      .filter((known): known is ChatMessage => known !== undefined);
    const original = originals[0];
    const excerptOf = (known: ChatMessage) => ({
      id: known.id,
      excerpt: known.text.replace(/\s+/g, " ").trim().slice(0, 300),
    });
    const attachments = (input.attachmentIds ?? [])
      .map((id) => this.files.get(id))
      .filter((file): file is StoredFile => file !== undefined);
    const message = chatMessageSchema.parse({
      id: `msg-${seq}`,
      seq,
      role: "owner",
      text: input.text,
      replyTo:
        original === undefined
          ? null
          : { id: original.id, excerpt: original.text.replace(/\s+/g, " ").trim().slice(0, 300) },
      replyTos: originals.map(excerptOf),
      pinnedAt: null,
      subjectId: input.subjectId ?? null,
      clientId: input.clientId,
      turnId: null,
      cards: [],
      attachments: attachments.map((file) => file.ref),
      pendingRefs: input.pendingRefs ?? [],
      ...this.ownerRequestOf(input.ownerRequestKey),
      at: NOW + seq,
    });
    this.messages.push(message);
    for (const file of attachments) file.messageId = message.id;
    return message;
  }

  /** The reference a message carries when it is about a request the fake holds (as the daemon checks it against its records). */
  private ownerRequestOf(key: string | undefined): { ownerRequest?: { key: string; title: string } } {
    const known = key === undefined ? undefined : this.ownerRequests.get(key);
    return key === undefined || known === undefined ? {} : { ownerRequest: { key, title: known.title } };
  }

  /** A message of the assistant: kept in the history and published, as the daemon does when it answers. */
  say(
    text: string,
    options: {
      turnId?: string | null;
      cards?: ChatMessage["cards"];
      attachments?: FileRef[];
      /** The message this one answers (a quote); its original may be one the history no longer has. */
      replyTo?: { id: string; excerpt: string };
      /** Says it as the owner (a message already sent, for a test that starts with a history). */
      asOwner?: boolean;
      subjectId?: string;
      /** The assistant marked this message as needing the owner's special attention (its reason). */
      attention?: { reason: string };
    } = {},
  ): ChatMessage {
    const seq = this.messages.length + 1;
    const message = chatMessageSchema.parse({
      id: `msg-${seq}`,
      seq,
      role: options.asOwner === true ? "owner" : "assistant",
      text,
      replyTo: options.replyTo ?? null,
      pinnedAt: null,
      subjectId: options.subjectId ?? null,
      clientId: options.asOwner === true ? `seed-${seq}` : null,
      turnId: options.turnId ?? null,
      cards: options.cards ?? [],
      attachments: options.attachments ?? [],
      pendingRefs: [],
      ...(options.attention === undefined ? {} : { attention: options.attention }),
      at: NOW + seq,
    });
    this.messages.push(message);
    for (const file of options.attachments ?? []) {
      const stored = this.files.get(file.id);
      if (stored !== undefined) stored.messageId = message.id;
    }
    if (options.asOwner === true) {
      this.publish({ type: "message.accepted", message, clientId: message.clientId ?? `seed-${seq}` });
    } else {
      this.publish({ type: "assistant.message", turnId: message.turnId ?? "turn-0", message });
    }
    return message;
  }

  /**
   * Puts a file in the store as the daemon does for an upload (or for a file the assistant made). Throws a
   * `{ reason }` object when the file is refused: a type the chat does not take, a file too big, a full store.
   */
  storeFile(
    name: string,
    mime: string,
    bytes: Buffer,
    origin: FileRef["origin"] = "owner",
    recorded = false,
  ): FileRef {
    const kind = kindOf(mime);
    if (kind === null) throw { reason: "unsupported_type" };
    if (this.quotaFull) throw { reason: "quota_exceeded" };
    const ref = fileRefSchema.parse({
      id: `file-${randomUUID()}`,
      hash: createHash("sha256").update(bytes).digest("hex"),
      name,
      mime,
      size: bytes.length,
      kind,
      origin,
      available: true,
      ...(recorded ? { recorded: true } : {}),
    });
    this.files.set(ref.id, { ref, bytes, createdAt: NOW + this.files.size + 1, messageId: null });
    return ref;
  }

  /** The `chatState` answer the fake gives. */
  state(): ChatStateOutput {
    const pending = [...this.approvals.entries()].filter(([, state]) => state === "pending");
    return {
      lastEventId: this.lastId,
      status: this.running === null ? "ready" : "working",
      queuePosition: null,
      turnId: this.running?.turnId ?? null,
      pins: this.pins,
      pendingApprovals: pending.map(([approvalId]) => ({
        approvalId,
        summary: "Send the quote",
        destination: "Ana",
        expiresAt: NOW + 600_000,
        messageId: "msg-1",
      })),
      pendingGate: this.pendingGate,
      contextPercent: this.contextPercent,
      summary: this.summary === null ? null : { at: this.summary.at, edited: this.summary.edited },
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
    try {
      const ref = this.storeFile(
        name,
        detectMime(bytes),
        bytes,
        "owner",
        url.searchParams.get("recorded") === "1",
      );
      this.uploads.push({ name, size: bytes.length });
      this.send(res, 200, { ok: true, data: { file: ref } });
    } catch (refusal) {
      const reason = (refusal as { reason?: keyof typeof UPLOAD_REFUSALS }).reason;
      if (reason === undefined) throw refusal;
      this.refuse(res, { status: UPLOAD_REFUSALS[reason], code: "POLICY_DENIED", reason, message: reason });
    }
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
      "content-disposition": `${url.searchParams.get("inline") === "1" && (this.inlineAnything || held.ref.kind === "audio") ? "inline" : "attachment"}; filename="${held.ref.name}"`,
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
    const match = /^\/rpc\/((?:chat|ownerRequest)[A-Za-z]+)$/.exec(url.pathname);
    if (match?.[1] === undefined || req.method !== "POST") {
      return this.send(res, 404, {
        ok: false,
        error: { code: "NOT_FOUND", message: `No route for ${req.method} ${url.pathname}.` },
      });
    }
    const method = match[1] as
      | keyof typeof CHAT_RPC_INPUT_SCHEMAS
      | keyof typeof OWNER_REQUEST_RPC_INPUT_SCHEMAS;
    const schema: z.ZodType | undefined = { ...CHAT_RPC_INPUT_SCHEMAS, ...OWNER_REQUEST_RPC_INPUT_SCHEMAS }[
      method
    ];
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
        return this.runHistory(input as { before?: number; around?: string; limit?: number });
      case CHAT_RPC.pin:
        return this.runPin((input as { messageId: string }).messageId, true);
      case CHAT_RPC.unpin:
        return this.runPin((input as { messageId: string }).messageId, false);
      case CHAT_RPC.flag:
        return this.runFlag(input as { messageId: string; flag: ChatFlag }, true);
      case CHAT_RPC.unflag:
        return this.runFlag(input as { messageId: string; flag: ChatFlag }, false);
      case CHAT_RPC.flagged:
        return this.runFlagged(input as { flag: ChatFlag; limit?: number });
      case CHAT_RPC.fileList:
        return this.runFileList(input as { direction: "received" | "sent"; before?: number; limit?: number });
      case CHAT_RPC.fileLink:
        return this.files.has((input as { fileId: string }).fileId)
          ? { data: { token: LINK_TOKEN, expiresAt: NOW + 300_000 } }
          : { refusal: { status: 404, code: "NOT_FOUND", reason: "not_found", message: "no such file" } };
      case CHAT_RPC.search:
        return { data: { results: this.runSearch(input as { q: string; limit?: number }) } };
      case CHAT_RPC.summaryGet:
        return { data: { summary: this.summary } };
      case CHAT_RPC.summarySet: {
        this.summary = { text: (input as { text: string }).text, at: this.summary?.at ?? NOW, edited: true };
        this.publish({ type: "summary.updated" });
        return { data: { summary: this.summary } };
      }
      case CHAT_RPC.summaryClear:
        this.summary = null;
        this.publish({ type: "summary.updated" });
        return { data: { summary: null } };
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
      case OWNER_REQUEST_RPC.detail:
        return { data: { detail: this.ownerRequests.get((input as { key: string }).key) ?? null } };
      case OWNER_REQUEST_RPC.decide:
        return this.runOwnerDecide(input as OwnerRequestDecideInput);
      case CHAT_RPC.presence:
        this.presence.push((input as { openTabs: number }).openTabs);
        return { data: {} };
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

  private runHistory(input: {
    before?: number;
    around?: string;
    limit?: number;
  }): { data: unknown } | { refusal: Refusal } {
    const limit = Math.min(input.limit ?? this.pageSize, this.pageSize);
    if (input.around !== undefined) {
      const index = this.messages.findIndex((message) => message.id === input.around);
      if (index < 0) {
        return {
          refusal: {
            status: 404,
            code: "NOT_FOUND",
            reason: "message_not_found",
            message: "no such message",
          },
        };
      }
      const half = Math.max(1, Math.floor(limit / 2));
      const from = Math.max(0, index - half);
      const to = Math.min(this.messages.length, index + half + 1);
      return {
        data: {
          messages: this.messages.slice(from, to),
          hasMoreBefore: from > 0,
          hasMoreAfter: to < this.messages.length,
        },
      };
    }
    const before = input.before;
    const older = before === undefined ? this.messages : this.messages.filter((m) => m.seq < before);
    const page = older.slice(Math.max(0, older.length - limit));
    return { data: { messages: page, hasMoreBefore: page.length < older.length, hasMoreAfter: false } };
  }

  /** A plain case-insensitive match over the whole history, newest first (the real assistant searches its store). */
  private runSearch(input: { q: string; limit?: number }): ChatSearchResult[] {
    const wanted = input.q.toLowerCase();
    return this.messages
      .filter((message) => message.role !== "system" && message.text.toLowerCase().includes(wanted))
      .sort((a, b) => b.seq - a.seq)
      .slice(0, input.limit ?? 20)
      .map((message) => ({
        messageId: message.id,
        seq: message.seq,
        at: message.at,
        role: message.role,
        excerpt: message.text.replace(/\s+/g, " ").trim().slice(0, 300),
      }));
  }

  /**
   * The session was replaced: the summary is written (or not), `context.rotated` goes out and, when asked, the point is
   * also stored as a system message with a notice card (what loaded history shows on a later visit).
   */
  rotate(options: { summaryText?: string | null; storeMarker?: boolean } = {}): void {
    const text = options.summaryText ?? null;
    this.summary = text === null ? null : { text, at: NOW + this.lastId + 1, edited: false };
    this.contextPercent = null;
    if (options.storeMarker === true) {
      const seq = this.messages.length + 1;
      this.messages.push(
        chatMessageSchema.parse({
          id: `msg-${seq}`,
          seq,
          role: "system",
          text: "",
          replyTo: null,
          pinnedAt: null,
          subjectId: null,
          clientId: null,
          turnId: null,
          cards: [
            {
              kind: "notice",
              code: text === null ? "context_rotated" : "context_summarized",
              text: "",
            },
          ],
          attachments: [],
          pendingRefs: [],
          at: NOW + this.lastId + 1,
        }),
      );
    }
    this.publish({ type: "context.rotated", summaryAt: this.summary?.at ?? null });
  }

  private runPin(messageId: string, pin: boolean): { data: unknown } | { refusal: Refusal } {
    const target = this.messages.find((message) => message.id === messageId);
    if (target === undefined) {
      return {
        refusal: { status: 404, code: "NOT_FOUND", reason: "message_not_found", message: "no such message" },
      };
    }
    const pinned = this.pins.some((known) => known.messageId === messageId);
    if (pin && !pinned) {
      if (this.pins.length >= 3) {
        return {
          refusal: { status: 409, code: "POLICY_DENIED", reason: "too_many_pins", message: "three pins" },
        };
      }
      const flat = target.text.replace(/\s+/g, " ").trim();
      this.pins.unshift({
        messageId,
        seq: target.seq,
        role: target.role,
        excerpt: flat === "" ? (target.attachments[0]?.name ?? "") : flat.slice(0, 300),
        pinnedAt: NOW + this.lastId + 1,
      });
      this.publish({ type: "message.pinned", messageId });
    } else if (!pin && pinned) {
      this.pins = this.pins.filter((known) => known.messageId !== messageId);
      this.publish({ type: "message.unpinned", messageId });
    }
    return { data: { pins: this.pins } };
  }

  private runFlag(
    input: { messageId: string; flag: ChatFlag },
    on: boolean,
  ): { data: unknown } | { refusal: Refusal } {
    const index = this.messages.findIndex((message) => message.id === input.messageId);
    const target = this.messages[index];
    if (target === undefined) {
      return {
        refusal: { status: 404, code: "NOT_FOUND", reason: "message_not_found", message: "no such message" },
      };
    }
    const has = target.flags.includes(input.flag);
    if (has !== on) {
      const wanted = on ? [...target.flags, input.flag] : target.flags.filter((flag) => flag !== input.flag);
      const flags = CHAT_FLAGS.filter((flag) => wanted.includes(flag));
      this.messages[index] = { ...target, flags };
      this.publish({ type: "message.flagged", messageId: target.id, flags });
    }
    return { data: { messageId: target.id, flags: this.messages[index]?.flags ?? [] } };
  }

  private runFlagged(input: { flag: ChatFlag; limit?: number }): { data: unknown } {
    const results = this.messages
      .filter((message) => message.flags.includes(input.flag))
      .sort((a, b) => b.seq - a.seq)
      .slice(0, input.limit ?? 20)
      .map((message) => ({
        messageId: message.id,
        seq: message.seq,
        at: message.at,
        role: message.role,
        excerpt: message.text.replace(/\s+/g, " ").trim().slice(0, 300),
        flags: message.flags,
      }));
    return { data: { results } };
  }

  /** The assistant's own words: "received" are the owner's uploads, "sent" are the files it delivered. */
  private runFileList(input: { direction: "received" | "sent"; before?: number; limit?: number }): {
    data: { files: ChatFileEntry[] };
  } {
    const wanted = (stored: StoredFile): boolean =>
      input.direction === "received" ? stored.ref.origin === "owner" : stored.ref.origin !== "owner";
    const files = [...this.files.values()]
      .filter(wanted)
      .filter((stored) => input.before === undefined || stored.createdAt < input.before)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, input.limit ?? 50)
      .map((stored) => ({ ...stored.ref, createdAt: stored.createdAt, messageId: stored.messageId }));
    return { data: { files } };
  }

  private runSend(input: ChatSendInput): { message: ChatMessage; duplicate: boolean } {
    const known = this.messages.find((message) => message.clientId === input.clientId);
    if (known !== undefined) return { message: known, duplicate: true };
    const message = this.ownerMessage(input);
    this.turnsStarted += 1;
    this.publish({ type: "message.accepted", message, clientId: input.clientId });
    if (this.transcript !== null && message.attachments.some((file) => file.kind === "audio")) {
      const text = this.transcript;
      setTimeout(
        () =>
          this.publish({
            type: "message.updated",
            messageId: message.id,
            fields: { transcript: text, text },
          }),
        150,
      ).unref();
    }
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

  /** The decision of an owner request through the gate: the refusals are the ones of `ChatReason`, as the daemon gives them. */
  private runOwnerDecide(input: OwnerRequestDecideInput): { data: unknown } | { refusal: Refusal } {
    const known = this.ownerRequests.get(input.key);
    const refuse = (status: number, code: string, reason: string, extra?: Record<string, unknown>) => ({
      refusal: { status, code, reason, message: reason, ...(extra === undefined ? {} : { extra }) },
    });
    if (known === undefined) return refuse(404, "NOT_FOUND", "not_found");
    if (known.state !== "open") return refuse(409, "CONFLICT", "already_resolved");
    const allowed = input.decision === "approve" ? known.actions.approve : known.actions.deny;
    if (!allowed) return refuse(400, "INVALID_INPUT", "not_decidable");
    if (input.decision === "approve" && known.actions.code) {
      if (input.code === undefined) return refuse(400, "INVALID_INPUT", "code_required");
      if (this.ownerGate.attemptsLeft <= 0) {
        return refuse(429, "RATE_LIMITED", "gate_locked", { limit: 3, windowSec: 600, retryAfterSec: 120 });
      }
      if (input.code !== this.ownerGate.code) {
        this.ownerGate.attemptsLeft -= 1;
        return refuse(403, "POLICY_DENIED", "gate_denied", { attemptsLeft: this.ownerGate.attemptsLeft });
      }
    }
    this.ownerRequests.set(input.key, { ...known, state: "ended" });
    this.decisions.push({ key: input.key, decision: input.decision });
    return { data: { state: input.decision === "approve" ? "approved" : "denied" } };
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
