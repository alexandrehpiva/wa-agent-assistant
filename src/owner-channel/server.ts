/**
 * Owner channel server: a local Unix socket where the owner's programs (providers) connect, introduce themselves and
 * open code requests. Rules from section 3 of the contract:
 *  - the socket directory belongs to the user, with mode 0700 (created here if missing); if it exists and is not the
 *    user's or is writable by group/others, the server does not listen and logs `owner_channel_untrusted_path`;
 *  - the socket has mode 0600; an old file at the path is only removed if it is a socket owned by the user;
 *  - JSON lines of up to 16 KiB (above that the connection is closed); `hello` first; one open request per connection;
 *  - a connection that drops with a request open closes the request and tells the owner (the broker writes the text).
 * The `OwnerChannelBroker` owns the request state; this file only does transport and method validation.
 * Params, results and events (which carry the owner's code) never reach a log.
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import { isOwnDirectory, isOwnSocket } from "../core/own-socket.js";
import type { OpenOutcome, OwnerChannelBroker, OwnerChannelLogger } from "./broker.js";
import {
  ChannelClosedReason,
  ErrorCode,
  EventType,
  errorLine,
  eventLine,
  isKnownMethod,
  MAX_LINE_BYTES,
  Method,
  okLine,
  PROTOCOL_VERSION,
  type ProviderInfo,
  parseCancel,
  parseClientMessage,
  parseHello,
  parseOpenRequest,
  parseVerdict,
  type ServerEvent,
  SUPPORTED_KINDS,
} from "./protocol.js";

const DIR_MODE = 0o700;
const SOCKET_MODE = 0o600;
const NEWLINE = 0x0a;

export interface OwnerChannelServerOptions {
  socketPath: string;
  broker: OwnerChannelBroker;
  logger?: OwnerChannelLogger;
  /** Test hook: expected owner of the files (default: the process user). */
  uid?: number;
}

/** One provider connection: processes the lines in order, one at a time. */
class Connection {
  private buffer: Buffer = Buffer.alloc(0);
  private chain: Promise<void> = Promise.resolve();
  private provider: ProviderInfo | null = null;
  private openRequestId: string | null = null;
  private closed = false;
  private notifiedClosed = false;
  /**
   * Events that arrive while `open_request` has not replied yet (the owner may answer before the frame finishes
   * sending): they wait here and go out only after the result, so the provider already knows the `requestId`.
   */
  private held: ServerEvent[] | null = null;

  constructor(
    private readonly socket: Socket,
    private readonly broker: OwnerChannelBroker,
    private readonly logger: OwnerChannelLogger | undefined,
    private readonly onEnd: (connection: Connection) => void,
  ) {
    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    socket.on("error", () => this.end());
    socket.on("close", () => this.end());
  }

  /** The assistant stopped: notify once and shut down. */
  shutdown(): void {
    // The broker already closed the requests (`bind(null)`); this is not "the program gave up".
    this.openRequestId = null;
    this.notify({ type: EventType.ChannelClosed, reason: ChannelClosedReason.AssistantStopped });
    this.socket.end();
    this.socket.destroy();
    this.end();
  }

  private notify(event: ServerEvent): void {
    if (event.type === EventType.ChannelClosed) {
      if (this.notifiedClosed) return;
      this.notifiedClosed = true;
    }
    if (this.closed || !this.socket.writable) return;
    this.socket.write(eventLine(event));
  }

  private onData(chunk: Buffer): void {
    if (this.closed) return;
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (let index = this.buffer.indexOf(NEWLINE); index >= 0; index = this.buffer.indexOf(NEWLINE)) {
      const line = this.buffer.subarray(0, index);
      this.buffer = this.buffer.subarray(index + 1);
      if (line.length > MAX_LINE_BYTES) return void this.drop();
      const text = line.toString("utf8");
      if (text.trim() === "") continue;
      this.chain = this.chain.then(() => this.handle(text)).catch(() => undefined);
    }
    if (this.buffer.length > MAX_LINE_BYTES) this.drop();
  }

  private drop(): void {
    this.buffer = Buffer.alloc(0);
    this.socket.destroy();
    this.end();
  }

  private end(): void {
    if (this.closed) return;
    this.closed = true;
    const requestId = this.openRequestId;
    this.openRequestId = null;
    if (requestId !== null && this.broker.isOpen(requestId)) this.broker.providerGone(requestId);
    this.onEnd(this);
  }

  private reply(line: string): void {
    if (!this.closed && this.socket.writable) this.socket.write(line);
  }

  private async handle(text: string): Promise<void> {
    // Lines already queued when the connection dropped (or was closed for being too long) are not processed.
    if (this.closed) return;
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return this.reply(errorLine(null, ErrorCode.BadRequest));
    }
    const message = parseClientMessage(raw);
    if (!message.ok) return this.reply(errorLine(null, message.code));
    const { id, method, params } = message.value;
    try {
      const failure = await this.dispatch(id, method, params);
      if (failure !== null) this.reply(errorLine(id, failure));
    } catch {
      this.logger?.warn({ event: "owner_channel_internal_error" }, "owner channel handler failed");
      this.reply(errorLine(id, ErrorCode.Internal));
    }
  }

  /** Replies by itself on success; returns the error code on failure. */
  private async dispatch(
    id: number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<ErrorCode | null> {
    if (method !== Method.Hello && this.provider === null) return ErrorCode.HelloRequired;
    if (!isKnownMethod(method)) return ErrorCode.UnknownMethod;
    switch (method) {
      case Method.Hello:
        return this.hello(id, params);
      case Method.OpenRequest:
        return this.openRequest(id, params);
      case Method.Verdict:
        return this.verdict(id, params);
      case Method.CancelRequest:
        return this.cancel(id, params);
    }
  }

  private hello(id: number, params: Record<string, unknown>): ErrorCode | null {
    if (this.provider !== null) return ErrorCode.BadRequest;
    const parsed = parseHello(params);
    if (!parsed.ok) return parsed.code;
    this.provider = parsed.value;
    this.logger?.info(
      { event: "owner_channel_provider_connected", providerId: parsed.value.id },
      "owner channel provider connected",
    );
    this.reply(
      okLine(id, {
        protocol: PROTOCOL_VERSION,
        kinds: [...SUPPORTED_KINDS],
        channelReady: this.broker.channelReady,
      }),
    );
    return null;
  }

  private async openRequest(id: number, params: Record<string, unknown>): Promise<ErrorCode | null> {
    const parsed = parseOpenRequest(params);
    if (!parsed.ok) return parsed.code;
    if (this.openRequestId !== null && this.broker.isOpen(this.openRequestId)) return ErrorCode.TooManyOpen;
    this.openRequestId = null;
    const provider = this.provider as ProviderInfo;
    const held: ServerEvent[] = [];
    this.held = held;
    let opened: OpenOutcome;
    try {
      opened = await this.broker.openRequest(provider, parsed.value, {
        emit: (event) => (this.held === held ? held.push(event) : this.notify(event)),
      });
    } finally {
      this.held = null;
    }
    // A request that did not open: the provider never learned the `requestId`, so its events are not sent.
    if (!opened.ok) return opened.code;
    if (this.closed) {
      this.broker.providerGone(opened.value.requestId);
      return null;
    }
    this.openRequestId = opened.value.requestId;
    this.reply(okLine(id, opened.value));
    for (const event of held) this.notify(event);
    return null;
  }

  private verdict(id: number, params: Record<string, unknown>): ErrorCode | null {
    const parsed = parseVerdict(params);
    if (!parsed.ok) return parsed.code;
    if (parsed.value.requestId !== this.openRequestId) return ErrorCode.NoRequest;
    const failure = this.broker.verdict(parsed.value.requestId, parsed.value.outcome);
    if (failure !== null) return failure;
    this.reply(okLine(id, {}));
    return null;
  }

  private cancel(id: number, params: Record<string, unknown>): ErrorCode | null {
    const parsed = parseCancel(params);
    if (!parsed.ok) return parsed.code;
    if (parsed.value.requestId !== this.openRequestId) return ErrorCode.NoRequest;
    if (!this.broker.cancelRequest(parsed.value.requestId)) return ErrorCode.NoRequest;
    this.reply(okLine(id, {}));
    return null;
  }
}

export class OwnerChannelServer {
  private server: Server | null = null;
  private readonly connections = new Set<Connection>();
  private readonly uid: number | undefined;
  /** Each `start`/`stop` bumps the epoch: a `start` that finishes after a `stop` undoes what it did. */
  private epoch = 0;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: OwnerChannelServerOptions) {
    this.uid = options.uid ?? process.getuid?.();
  }

  get listening(): boolean {
    return this.server !== null;
  }

  /** Starts listening. `false` if the path is not trusted (it does not listen) or it is already listening. */
  start(): Promise<boolean> {
    // `start` and `stop` are serialized: each `start` takes an epoch and only acts if it is still current when its turn comes.
    const epoch = ++this.epoch;
    const run = this.queue.then(() => this.listen(epoch));
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async listen(epoch: number): Promise<boolean> {
    if (epoch !== this.epoch || this.server) return false;
    const path = this.options.socketPath;
    if (!this.preparePath(path)) {
      this.options.logger?.warn(
        { event: "owner_channel_untrusted_path" },
        "owner channel path is not trusted",
      );
      return false;
    }
    const server = createServer((socket) => {
      const connection = new Connection(socket, this.options.broker, this.options.logger, (ended) =>
        this.connections.delete(ended),
      );
      this.connections.add(connection);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(path, () => {
          server.off("error", reject);
          resolve();
        });
      });
      chmodSync(path, SOCKET_MODE);
    } catch {
      server.close();
      this.options.logger?.warn({ event: "owner_channel_listen_failed" }, "owner channel could not listen");
      return false;
    }
    server.on("error", () => undefined);
    if (epoch !== this.epoch) {
      // A `stop` arrived during `listen`: this socket is the one this `start` created (any new `start` waits in the queue).
      server.close();
      this.removeSocketFile();
      return false;
    }
    this.server = server;
    return true;
  }

  /** Stops listening: sends `channel_closed`, ends the connections and removes the socket. Effects start immediately. */
  stop(): void {
    const server = this.server;
    this.server = null;
    this.epoch += 1;
    for (const connection of [...this.connections]) connection.shutdown();
    this.connections.clear();
    if (!server) return;
    server.close();
    this.removeSocketFile();
  }

  private removeSocketFile(): void {
    const path = this.options.socketPath;
    if (!isOwnSocket(path, this.uid)) return;
    try {
      unlinkSync(path);
    } catch {
      // already removed
    }
  }

  /** Socket directory ready and trusted, and the path free. */
  private preparePath(path: string): boolean {
    const dir = dirname(path);
    try {
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true, mode: DIR_MODE });
        chmodSync(dir, DIR_MODE);
      }
      if (!isOwnDirectory(dir, this.uid)) return false;
      let stat: ReturnType<typeof lstatSync> | null = null;
      try {
        stat = lstatSync(path);
      } catch {
        stat = null;
      }
      if (stat === null) return true;
      if (!isOwnSocket(path, this.uid)) return false;
      unlinkSync(path);
      return true;
    } catch {
      return false;
    }
  }
}
