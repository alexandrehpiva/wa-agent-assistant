/**
 * `BaileysDriver`: `WaDriver` implementation on top of Baileys 7.0.0-rc14 (WhatsApp Web, linked device).
 *
 * Responsibilities: session (multi-file auth), connection lifecycle with controlled reconnection,
 * translation of Baileys events into `DriverEvent`, and commands (send, chat actions, groups, media).
 * Knows nothing about policy, the store or MCP. Never deletes the session, except in `logout()`.
 */
import { createWriteStream, constants as fsConstants } from "node:fs";
import { chmod, mkdir, open, readdir, rm, stat, unlink } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import { type Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import makeWASocket, {
  type AuthenticationState,
  type ConnectionState as BaileysConnectionState,
  type BaileysEventMap,
  Browsers,
  DEFAULT_CONNECTION_CONFIG,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  makeCacheableSignalKeyStore,
  type UserFacingSocketConfig,
  useMultiFileAuthState,
  type WAMessage,
  type WAMessageKey,
  type WASocket,
  type WAVersion,
} from "baileys";
import pino from "pino";
import type { AuthFileStore } from "../core/auth-files.js";
import type {
  DriverEvent,
  DriverListener,
  DriverMediaInput,
  DriverSendOptions,
  DriverSendResult,
  RawMessageStore,
  WaDriver,
} from "../core/driver.js";
import {
  brazilPhoneVariants,
  GROUP_SERVER,
  jidToPhone,
  phoneDigits,
  phoneToJid,
  stripDevice,
} from "../core/jid.js";
import { maskJid, maskPhone, REDACT_PATHS, safeLoggerOptions } from "../core/log-redaction.js";
import { type ConnectionState, type Contact, type GroupInfo, type Message, WaError } from "../core/types.js";
import { isSafeJid, isSafeReactionKey, toSafeMessageId } from "../core/untrusted.js";
import { useAuthFileStoreState } from "./auth-state.js";
import {
  type ChatPatch,
  mapChat,
  mapContact,
  mapGroup,
  mapNamedGroupChat,
  mergeContact,
  mergeGroup,
} from "./entity-mapper.js";
import { JidResolver } from "./jid-resolver.js";
import { LruMap } from "./lru.js";
import { buildMediaFileName, resolveMimetype, voiceNoteExtras } from "./media.js";
import {
  canonicalChat,
  isConversationMessage,
  type MappedMessage,
  mapMessage,
  mapMessageUpdate,
  secondsToMillis,
} from "./message-mapper.js";
import { decodeRaw, encodeRaw } from "./raw-codec.js";
import {
  BACKOFF_BASE_MS,
  BACKOFF_CAP_MS,
  classifyDisconnect,
  computeBackoffMs,
  RESTART_DELAY_MS,
  ReconnectScheduler,
  STABLE_CONNECTION_MS,
} from "./reconnect.js";
import { defaultVersionSources, resolveWaVersion, writeLastGoodVersion } from "./wa-version.js";

/** Baileys socket. Tests inject a fake one via `makeSocket`. */
export type WaSocket = WASocket;
export type SocketFactory = (config: UserFacingSocketConfig) => WaSocket;

/** Opens the media stream of an original message. Default: Baileys' `downloadMediaMessage`. */
export type MediaDownloader = (message: WAMessage, sock: WaSocket) => Promise<Readable>;

export interface BaileysDriverOptions {
  /** Session directory (`useMultiFileAuthState`). Created with 0700. */
  authDir: string;
  /** Default destination of `downloadMedia` when `destDir` is empty. */
  mediaDir?: string;
  logger?: pino.Logger;
  /** Asks the phone for the full history (arrives asynchronously in `messaging-history.set`). */
  syncFullHistory?: boolean;
  /** Socket factory; default `makeWASocket`. Exists for tests without network. */
  makeSocket?: SocketFactory;
  /** Resolves the WhatsApp Web version; default: online lookup with a timeout and a fallback to the bundled one. */
  resolveVersion?: () => Promise<WAVersion>;
  /** File (0600) with the last known-good version, written when the connection opens and read if the online lookup fails. */
  versionStatePath?: string;
  /**
   * Durable persistence of the original messages (survives a restart). Without it, only the in-memory LRU applies.
   * The driver does not know the store: it receives this ready-made port.
   */
  rawStore?: RawMessageStore;
  /** Downloads the media stream; default `downloadMediaMessage`. Exists for tests without network. */
  downloadMediaStream?: MediaDownloader;
  /** Randomness for the backoff jitter (injectable for tests). */
  random?: () => number;
  /**
   * Session in an encrypted database (`auth.sqlite`). Present: the session is read from and written to it and
   * `authDir` stays empty; absent: `useMultiFileAuthState(authDir)`, as before.
   */
  authStore?: AuthFileStore;
}

/**
 * The stored WhatsApp Web version goes stale. Once WhatsApp started rejecting (405) the version the driver had
 * fetched on connect, and the process kept insisting on it for 14 h. Fetches again after this time and right after a 405.
 */
export const VERSION_MAX_AGE_MS = 6 * 60 * 60_000;
/** Code WhatsApp closes the connection with for a client whose version is rejected. */
export const STATUS_VERSION_REJECTED = 405;
const FLOW_LOG_INTERVAL_MS = 60_000;
/**
 * After opening, WhatsApp delivers the backlog and sends the `ib/offline` signal ("done"); only then does it start
 * delivering live. In one real incident three connections never received that signal: Baileys flushed the buffer
 * on a timer (30 s) and carried on "connected", but no new message arrived until the next reconnection. Without
 * the signal within this deadline, the connection is rebuilt.
 */
export const OFFLINE_SYNC_TIMEOUT_MS = 60_000;
const LID_LOOKUP_TIMEOUT_MS = 5_000;
const PAIRING_WAIT_TIMEOUT_MS = 15_000;
const RAW_CACHE_SIZE = 5_000;
const DEFAULT_MEDIA_TIMEOUT_MS = 60_000;
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

class MediaTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Media download timed out after ${timeoutMs} ms.`);
  }
}

class MediaTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Media is above policy.maxMediaBytes (${maxBytes}); the download was aborted.`);
  }
}

/** Baileys `messageId` option, only when the caller pre-assigned an id (assistant ledger). */
function sendIdOption(opts: DriverSendOptions | undefined): { messageId?: string } {
  return opts?.messageId ? { messageId: opts.messageId } : {};
}

/** Transform that aborts the stream past `maxBytes` (no limit if undefined). */
function byteCap(maxBytes: number | undefined): Transform {
  let total = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      total += chunk.length;
      if (maxBytes !== undefined && total > maxBytes) callback(new MediaTooLargeError(maxBytes));
      else callback(null, chunk);
    },
  });
}

/** Context of one connection (one socket). Events from old sockets are ignored by generation. */
interface Connection {
  generation: number;
  sock: WaSocket;
  authState: AuthenticationState;
  saveCreds: () => Promise<void>;
  unsubscribe: () => void;
  openedAt: number | null;
  /** WhatsApp finished delivering the backlog (`receivedPendingNotifications`). */
  offlineSynced: boolean;
  offlineTimer: NodeJS.Timeout | null;
}

function statusCodeOf(error: unknown): number | undefined {
  if (error && typeof error === "object") {
    const output = (error as { output?: { statusCode?: unknown } }).output;
    if (typeof output?.statusCode === "number") return output.statusCode;
  }
  return undefined;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<undefined>((resolveTimeout) => {
    timer = setTimeout(() => resolveTimeout(undefined), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Escapes a vCard 3.0 text value (backslash, semicolon, comma, line breaks). */
export function escapeVCardText(value: string): string {
  return value.replace(/[\r\n]+/g, " ").replace(/[\\;,]/g, (c) => `\\${c}`);
}

/** vCard 3.0 with `waid` so WhatsApp recognizes the number. */
export function buildVCard(displayName: string, phone: string): string {
  const digits = phoneDigits(phone);
  return [
    "BEGIN:VCARD",
    "VERSION:3.0",
    `FN:${escapeVCardText(displayName)}`,
    `TEL;type=CELL;type=VOICE;waid=${digits}:+${digits}`,
    "END:VCARD",
  ].join("\n");
}

export class BaileysDriver implements WaDriver {
  private readonly authDir: string;
  private readonly mediaDir: string | undefined;
  private readonly log: pino.Logger;
  private readonly baileysLog: pino.Logger;
  private readonly syncFullHistory: boolean;
  private readonly makeSocket: SocketFactory;
  private readonly versionResolver: () => Promise<WAVersion>;
  private readonly versionStatePath: string | undefined;
  private readonly random: () => number;
  private readonly rawStore: RawMessageStore | undefined;
  private readonly mediaDownloader: MediaDownloader;
  private readonly authStore: AuthFileStore | undefined;

  private readonly listeners = new Set<DriverListener>();
  private readonly resolver = new JidResolver();
  private readonly rawCache = new LruMap<string, WAMessage>(RAW_CACHE_SIZE);
  private readonly contactCache = new LruMap<string, Contact>(20_000);
  private readonly groupCache = new LruMap<string, GroupInfo>(2_000);
  private readonly presenceSubscribed = new Set<string>();
  private readonly scheduler = new ReconnectScheduler();

  private state: ConnectionState = "stopped";
  private stateReason: string | undefined;
  private conn: Connection | null = null;
  private generation = 0;
  private running = false;
  private attempt = 0;
  private badSessionRetries = 0;
  private selfJid: string | null = null;
  private cachedVersion: WAVersion | null = null;
  private cachedVersionAt = 0;
  private eventQueue: Promise<void> = Promise.resolve();
  /**
   * Diagnostics: a socket once stayed "connected" without delivering any message for 30 min. Counts only the TYPE of
   * the packets received and the event queue (never content) and logs a periodic summary.
   */
  private readonly frameTags = new Map<string, number>();
  private lastFrameAt: number | null = null;
  private queueDepth = 0;
  private queueOldestAt: number | null = null;
  private upsertsSeen = 0;
  private flowTimer: NodeJS.Timeout | null = null;
  private permissionSweep: Promise<void> | null = null;

  constructor(options: BaileysDriverOptions) {
    this.authDir = resolve(options.authDir);
    this.mediaDir = options.mediaDir ? resolve(options.mediaDir) : undefined;
    this.syncFullHistory = options.syncFullHistory ?? false;
    this.makeSocket = options.makeSocket ?? ((config) => makeWASocket(config));
    this.versionStatePath = options.versionStatePath ? resolve(options.versionStatePath) : undefined;
    this.versionResolver = options.resolveVersion ?? (() => this.fetchVersion());
    this.random = options.random ?? Math.random;
    this.rawStore = options.rawStore;
    this.authStore = options.authStore;
    this.mediaDownloader =
      options.downloadMediaStream ??
      ((message, sock) =>
        downloadMediaMessage(
          message,
          "stream",
          {},
          { logger: this.baileysLog, reuploadRequest: (m) => sock.updateMediaMessage(m) },
        ));
    this.log = (options.logger ?? pino({ level: "info", ...safeLoggerOptions() }, pino.destination(2))).child(
      {
        component: "driver",
      },
    );
    // Baileys logs protocol objects (they may contain text/phone numbers): only warn+ and redacted.
    this.baileysLog = this.log.child(
      { class: "baileys" },
      { level: "warn", redact: { paths: REDACT_PATHS, censor: "[redacted]" } },
    );
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.attempt = 0;
    this.badSessionRetries = 0;
    this.setState("connecting");
    await this.connect();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.flowTimer) clearInterval(this.flowTimer);
    this.flowTimer = null;
    this.scheduler.cancel();
    this.teardownConnection();
    this.setState("stopped", "stop");
  }

  async logout(): Promise<void> {
    const conn = this.conn;
    if (conn && this.state === "connected") {
      try {
        await conn.sock.logout();
      } catch (error) {
        // Does not delete the local session if WhatsApp did not confirm the unlink.
        throw this.toWaError(error, "logout");
      }
    }
    this.running = false;
    this.scheduler.cancel();
    this.teardownConnection();
    await this.wipeSession();
    this.selfJid = null;
    this.setState("logged_out", "logout");
  }

  async requestPairingCode(phone: string): Promise<string> {
    const digits = phoneDigits(phone);
    if (digits.length < 8 || digits.length > 15) {
      throw new WaError("INVALID_INPUT", "Phone must be 8-15 digits in international format (no '+').");
    }
    if (
      !this.conn ||
      (this.state !== "connecting" && this.state !== "awaiting_login" && this.state !== "reconnecting")
    ) {
      throw new WaError("NOT_CONNECTED", "The socket is not awaiting login; call start() first.");
    }
    if (this.conn.authState.creds.registered) {
      throw new WaError("DRIVER_ERROR", "This session is already paired; logout() before pairing again.");
    }
    if (this.state !== "awaiting_login") {
      // The handshake is only ready when the first QR appears (awaiting_login state).
      const ready = await this.waitForState("awaiting_login", PAIRING_WAIT_TIMEOUT_MS);
      if (!ready || !this.conn)
        throw new WaError("NOT_CONNECTED", "The socket did not reach the login stage in time.");
    }
    const sock = this.conn.sock;
    let code: string;
    try {
      code = await sock.requestPairingCode(digits);
    } catch (error) {
      throw this.toWaError(error, "requestPairingCode");
    }
    this.log.info({ phone: maskPhone(digits) }, "pairing code issued");
    this.emit({ type: "pairing_code", code });
    return code;
  }

  onEvent(listener: DriverListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // ---------------------------------------------------------------------------
  // Connection (internal)
  // ---------------------------------------------------------------------------

  private emit(event: DriverEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        this.log.error({ err: error, eventType: event.type }, "driver listener threw");
      }
    }
  }

  private setState(
    state: ConnectionState,
    reason?: string,
    extra?: { accountJid?: string; accountLid?: string; accountName?: string },
  ): void {
    if (state === this.state && reason === this.stateReason && !extra) return;
    this.state = state;
    this.stateReason = reason;
    this.log.info({ state, reason }, "connection state");
    this.emit({ type: "connection", state, ...(reason ? { reason } : {}), ...extra });
  }

  private waitForState(target: ConnectionState, timeoutMs: number): Promise<boolean> {
    if (this.state === target) return Promise.resolve(true);
    return new Promise<boolean>((resolveWait) => {
      const finish = (value: boolean): void => {
        clearTimeout(timer);
        off();
        resolveWait(value);
      };
      const off = this.onEvent((event) => {
        if (event.type === "connection") {
          if (event.state === target) finish(true);
          else if (event.state === "stopped" || event.state === "logged_out") finish(false);
        }
      });
      const timer = setTimeout(() => finish(false), timeoutMs);
      timer.unref?.();
    });
  }

  /** WhatsApp Web version for the handshake (order and rules in `wa-version.ts`). */
  private async fetchVersion(): Promise<WAVersion> {
    const resolved = await resolveWaVersion({
      sources: defaultVersionSources(fetchLatestWaWebVersion, fetchLatestBaileysVersion),
      bundled: DEFAULT_CONNECTION_CONFIG.version,
      ...(this.versionStatePath ? { lastGoodPath: this.versionStatePath } : {}),
      log: this.log,
    });
    return resolved.version;
  }

  /** Stores the version that just opened the connection as the "last known-good version" (never drops the connection). */
  private rememberGoodVersion(): void {
    if (!this.versionStatePath || !this.cachedVersion) return;
    writeLastGoodVersion(this.versionStatePath, this.cachedVersion).catch((error) =>
      this.log.warn({ err: error }, "could not save the last good WhatsApp Web version"),
    );
  }

  private async ensureAuthDir(): Promise<void> {
    await mkdir(this.authDir, { recursive: true, mode: DIR_MODE });
    await chmod(this.authDir, DIR_MODE);
  }

  /** Tightens the session file permissions (0600). Coalesces concurrent calls. */
  private hardenPermissions(): Promise<void> {
    if (this.permissionSweep) return this.permissionSweep;
    this.permissionSweep = (async () => {
      try {
        const names = await readdir(this.authDir);
        await Promise.all(
          names.map((name) => chmod(join(this.authDir, name), FILE_MODE).catch(() => undefined)),
        );
      } catch (error) {
        this.log.debug({ err: error }, "could not harden session file permissions");
      } finally {
        this.permissionSweep = null;
      }
    })();
    return this.permissionSweep;
  }

  private async connect(): Promise<void> {
    const generation = ++this.generation;
    try {
      await this.ensureAuthDir();
      const { state, saveCreds } = this.authStore
        ? useAuthFileStoreState(this.authStore)
        : await useMultiFileAuthState(this.authDir);
      if (generation !== this.generation) return;
      if (this.cachedVersion === null || Date.now() - this.cachedVersionAt >= VERSION_MAX_AGE_MS) {
        this.cachedVersion = await this.versionResolver();
        // The bundled version is the fallback for when the lookup failed: try to fetch again on the next connection.
        const fallback = this.cachedVersion.join(".") === DEFAULT_CONNECTION_CONFIG.version.join(".");
        this.cachedVersionAt = fallback ? 0 : Date.now();
        // Array of numbers: the log's phone mask would erase the version if it were text.
        this.log.info({ version: [...this.cachedVersion] }, "WhatsApp Web version resolved");
      }
      if (generation !== this.generation) return;

      this.presenceSubscribed.clear();
      const sock = this.makeSocket({
        version: this.cachedVersion,
        // Look like Chrome on macOS (Baileys' default config for web).
        browser: Browsers.macOS("Chrome"),
        auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, this.baileysLog) },
        logger: this.baileysLog,
        printQRInTerminal: false,
        markOnlineOnConnect: false,
        syncFullHistory: this.syncFullHistory,
        generateHighQualityLinkPreview: false,
        // Status and newsletters are of no interest to the agent: do not even decrypt them.
        shouldIgnoreJid: (jid) => jid === "status@broadcast" || jid.endsWith("@newsletter"),
        getMessage: async (key) => {
          if (!key.remoteJid || !key.id) return undefined;
          return this.lookupRaw(key.remoteJid, toSafeMessageId(key.id))?.message ?? undefined;
        },
      });
      const conn: Connection = {
        generation,
        sock,
        authState: state,
        saveCreds,
        unsubscribe: () => undefined,
        openedAt: null,
        offlineSynced: false,
        offlineTimer: null,
      };
      conn.unsubscribe = sock.ev.process((events) => this.enqueue(conn, events));
      this.watchFrames(sock);
      this.conn = conn;
    } catch (error) {
      if (generation !== this.generation) return;
      this.log.error({ err: error }, "failed to open socket");
      this.scheduleBackoff("connect_failed");
    }
  }

  /** Serializes processing to preserve event order even with async steps. */
  private enqueue(conn: Connection, events: Partial<BaileysEventMap>): void {
    if (events["messages.upsert"]) this.upsertsSeen += 1;
    this.queueDepth += 1;
    this.queueOldestAt ??= Date.now();
    this.eventQueue = this.eventQueue
      .then(() => this.handleEvents(conn, events))
      .catch((error: unknown) => {
        this.log.error({ err: error }, "failed to handle baileys events");
      })
      .finally(() => {
        this.queueDepth -= 1;
        this.queueOldestAt = this.queueDepth > 0 ? Date.now() : null;
      });
  }

  /** Counts the type of each packet arriving from WhatsApp (no content) and summarizes every minute. */
  private watchFrames(sock: WaSocket): void {
    const ws = (sock as unknown as { ws?: { on?: (event: string, fn: (frame: unknown) => void) => void } })
      .ws;
    ws?.on?.("frame", (frame) => {
      const tag =
        typeof (frame as { tag?: unknown })?.tag === "string" ? (frame as { tag: string }).tag : "?";
      // Prefix: the log privacy filter erases any field named "message".
      const key = `tag_${tag}`;
      this.frameTags.set(key, (this.frameTags.get(key) ?? 0) + 1);
      this.lastFrameAt = Date.now();
    });
    if (this.flowTimer) return;
    this.flowTimer = setInterval(() => this.logFlow(), FLOW_LOG_INTERVAL_MS);
    this.flowTimer.unref?.();
  }

  private logFlow(): void {
    const now = Date.now();
    this.log.info(
      {
        event: "wa_flow",
        state: this.state,
        frames: Object.fromEntries(this.frameTags),
        lastFrameAgoMs: this.lastFrameAt === null ? null : now - this.lastFrameAt,
        upserts: this.upsertsSeen,
        queueDepth: this.queueDepth,
        queueStuckMs: this.queueOldestAt === null ? 0 : now - this.queueOldestAt,
      },
      "whatsapp traffic summary",
    );
    this.frameTags.clear();
    this.upsertsSeen = 0;
  }

  private isCurrent(conn: Connection): boolean {
    return conn.generation === this.generation;
  }

  private async handleEvents(conn: Connection, events: Partial<BaileysEventMap>): Promise<void> {
    if (!this.isCurrent(conn)) return;

    if (events["creds.update"]) {
      await conn.saveCreds();
      void this.hardenPermissions();
    }
    const mappings = [...(events["messaging-history.set"]?.lidPnMappings ?? [])];
    const lidUpdate = events["lid-mapping.update"];
    if (lidUpdate) mappings.push(lidUpdate);
    for (const mapping of mappings) this.resolver.learn(mapping.lid, mapping.pn);
    this.reemitContactsForMappings(mappings);

    const connection = events["connection.update"];
    if (connection) this.onConnectionUpdate(conn, connection);
    if (!this.isCurrent(conn)) return;

    const history = events["messaging-history.set"];
    if (history) await this.onHistory(conn, history);
    const upsert = events["messages.upsert"];
    if (upsert) await this.onMessagesUpsert(conn, upsert.messages, false);
    if (events["messages.update"]) this.onMessagesUpdate(events["messages.update"]);
    if (events["messages.reaction"]) this.onReactions(events["messages.reaction"]);
    if (events["chats.upsert"]) this.onChats(events["chats.upsert"], false);
    if (events["chats.update"]) this.onChats(events["chats.update"], true);
    if (events["contacts.upsert"]) this.onContacts(events["contacts.upsert"]);
    if (events["contacts.update"]) this.onContacts(events["contacts.update"]);
    if (events["groups.upsert"]) this.onGroupsUpsert(events["groups.upsert"]);
    if (events["groups.update"]) await this.onGroupsUpdate(conn, events["groups.update"]);
  }

  private onConnectionUpdate(conn: Connection, update: Partial<BaileysConnectionState>): void {
    if (update.qr) {
      this.setState("awaiting_login");
      this.emit({ type: "qr", qr: update.qr });
    }
    if (update.connection === "open") this.onOpen(conn);
    if (update.receivedPendingNotifications === true && !conn.offlineSynced) {
      conn.offlineSynced = true;
      if (conn.offlineTimer) clearTimeout(conn.offlineTimer);
      conn.offlineTimer = null;
      // Only now is the connection really good (live delivery): reset the backoff.
      this.attempt = 0;
      this.log.info({}, "offline sync complete");
    }
    if (update.connection === "close") this.onClose(conn, update.lastDisconnect?.error);
  }

  /** Without the end-of-backlog signal the connection does not deliver live; rebuild it. */
  private onOfflineSyncTimeout(conn: Connection): void {
    conn.offlineTimer = null;
    if (!this.isCurrent(conn) || conn.offlineSynced || !this.running) return;
    this.log.warn({ waitedMs: OFFLINE_SYNC_TIMEOUT_MS }, "offline sync never completed; reconnecting");
    this.teardownConnection();
    this.scheduleBackoff("offline_sync_stuck");
  }

  private onOpen(conn: Connection): void {
    conn.openedAt = Date.now();
    if (!conn.offlineSynced && !conn.offlineTimer) {
      conn.offlineTimer = setTimeout(() => this.onOfflineSyncTimeout(conn), OFFLINE_SYNC_TIMEOUT_MS);
      conn.offlineTimer.unref?.();
    }
    const user = conn.sock.user;
    if (user) {
      this.selfJid = this.resolver.canonical(user.id, user.lid ?? null);
    }
    this.rememberGoodVersion();
    this.setState("connected", undefined, {
      ...(this.selfJid ? { accountJid: this.selfJid } : {}),
      ...(user?.lid ? { accountLid: user.lid } : {}),
      ...(user?.name ? { accountName: user.name } : {}),
    });
    void this.seedGroups(conn);
  }

  private onClose(conn: Connection, error: unknown): void {
    const statusCode = statusCodeOf(error);
    const openedFor = conn.openedAt === null ? 0 : Date.now() - conn.openedAt;
    if (openedFor >= STABLE_CONNECTION_MS) {
      this.attempt = 0;
      this.badSessionRetries = 0;
    }
    const decision = classifyDisconnect(statusCode, {
      registered: conn.authState.creds.registered === true,
      awaitingLogin: this.state === "awaiting_login",
      badSessionRetries: this.badSessionRetries,
    });
    this.log.warn({ statusCode, action: decision.action }, "connection closed");
    if (statusCode === STATUS_VERSION_REJECTED) this.cachedVersion = null;
    this.teardownConnection();

    switch (decision.action) {
      case "logged_out":
        // Session revoked: do NOT reconnect and do NOT delete anything (the account owner decides, via logout()).
        this.running = false;
        this.setState("logged_out", "logged_out");
        return;
      case "stop":
        this.running = false;
        this.setState("stopped", decision.reason);
        return;
      case "restart":
        this.setState("reconnecting", decision.reason);
        this.scheduleReconnect(RESTART_DELAY_MS + Math.round(this.random() * 250));
        return;
      case "backoff":
        if (decision.countsAsBadSession) this.badSessionRetries += 1;
        this.scheduleBackoff(decision.reason);
        return;
    }
  }

  private scheduleBackoff(reason: string): void {
    const delay = computeBackoffMs(this.attempt, {
      baseMs: BACKOFF_BASE_MS,
      capMs: BACKOFF_CAP_MS,
      random: this.random,
    });
    this.attempt += 1;
    this.setState("reconnecting", reason);
    this.log.info({ attempt: this.attempt, delayMs: delay, reason }, "scheduling reconnect");
    this.scheduleReconnect(delay);
  }

  private scheduleReconnect(delayMs: number): void {
    if (!this.running) return;
    this.scheduler.schedule(delayMs, () => {
      if (this.running) void this.connect();
    });
  }

  /** Releases the current socket (idempotent). Events still arriving from it are dropped by generation. */
  private teardownConnection(): void {
    this.generation += 1;
    const conn = this.conn;
    this.conn = null;
    if (!conn) return;
    if (conn.offlineTimer) clearTimeout(conn.offlineTimer);
    conn.offlineTimer = null;
    try {
      conn.unsubscribe();
    } catch (error) {
      this.log.debug({ err: error }, "unsubscribe failed");
    }
    try {
      void Promise.resolve(conn.sock.end(undefined)).catch(() => undefined);
    } catch (error) {
      this.log.debug({ err: error }, "socket end failed");
    }
  }

  /** Removes the local session files. Only called by `logout()`. */
  private async wipeSession(): Promise<void> {
    await this.ensureAuthDir();
    const names = await readdir(this.authDir);
    await Promise.all(names.map((name) => rm(join(this.authDir, name), { recursive: true, force: true })));
    this.authStore?.clear();
    this.rawCache.clear();
    this.log.info("local session removed");
  }

  // ---------------------------------------------------------------------------
  // Baileys events -> DriverEvent
  // ---------------------------------------------------------------------------

  private mapContext() {
    return { resolver: this.resolver, selfJid: this.selfJid };
  }

  private rawKey(chatJid: string, id: string): string {
    return `${this.resolver.canonical(chatJid)}|${id}`;
  }

  /**
   * Original of the message: LRU first, then the durable store (re-warming the LRU). For plain text the durable
   * original only has the key (`message` absent): use `lookupFullRaw` when the content is needed.
   */
  private lookupRaw(chatJid: string, id: string): WAMessage | undefined {
    const key = this.rawKey(chatJid, id);
    const cached = this.rawCache.get(key);
    if (cached) return cached;
    const bytes = this.rawStore?.get(this.resolver.canonical(chatJid), id);
    if (!bytes) return undefined;
    try {
      const decoded = decodeRaw(bytes);
      this.rawCache.set(key, decoded);
      return decoded;
    } catch (error) {
      this.log.warn({ err: error }, "stored raw message could not be decoded");
      return undefined;
    }
  }

  /** Like `lookupRaw`, but only returns originals with content (needed to download/forward). */
  private lookupFullRaw(chatJid: string, id: string): WAMessage | undefined {
    const raw = this.lookupRaw(chatJid, id);
    return raw?.message ? raw : undefined;
  }

  /**
   * Stores in the LRU and, if there is a `rawStore`, durably. A persistence failure never drops the event.
   * The id is chosen by the sender: if an original from another owner already exists (different sender or `fromMe`),
   * the original is kept, the new one is discarded and a masked warning is logged.
   */
  private rememberRaw(
    chatJid: string,
    id: string,
    wa: WAMessage,
    owner?: { senderJid: string | null; fromMe: boolean },
  ): void {
    const cacheKey = this.rawKey(chatJid, id);
    if (this.rawStore) {
      let accepted = true;
      try {
        accepted = this.rawStore.put(
          this.resolver.canonical(chatJid),
          id,
          encodeRaw(wa),
          secondsToMillis(wa.messageTimestamp, Date.now()),
          owner,
        );
      } catch (error) {
        this.log.warn({ err: error }, "raw message could not be persisted");
      }
      if (!accepted) {
        this.log.warn({ chat: maskJid(chatJid) }, "ignored an original whose id belongs to another sender");
        return;
      }
    } else {
      const existing = this.rawCache.get(cacheKey);
      if (owner && existing && existing.key.fromMe !== wa.key.fromMe) {
        this.log.warn({ chat: maskJid(chatJid) }, "ignored an original whose id belongs to another sender");
        return;
      }
    }
    this.rawCache.set(cacheKey, wa);
  }

  private forgetRaw(chatJid: string, id: string): void {
    this.rawCache.delete(this.rawKey(chatJid, id));
    try {
      this.rawStore?.delete(this.resolver.canonical(chatJid), id);
    } catch (error) {
      this.log.warn({ err: error }, "raw message could not be removed");
    }
  }

  /**
   * Replaces the in-RAM original with a key-only version (the same shape as the durable original of plain text):
   * the content goes away, the key (with the `@lid` or phone form the server used) still serves to revoke.
   * Does not touch the durable store (plain text already stores only the key) and makes no network call.
   */
  scrubRaw(chatJid: string, id: string): void {
    const cacheKey = this.rawKey(chatJid, id);
    const cached = this.rawCache.get(cacheKey);
    if (!cached) return;
    this.rawCache.set(cacheKey, {
      key: cached.key,
      messageTimestamp: cached.messageTimestamp,
      participant: cached.participant,
      pushName: cached.pushName,
    });
  }

  /** Queries the LID -> phone mapping in Signal for the still-unknown LIDs. */
  private async hydrateLids(conn: Connection, jids: Iterable<string | null | undefined>): Promise<void> {
    const unknown = this.resolver.unknownLids(jids);
    if (unknown.length === 0) return;
    try {
      const mappings = await withTimeout(
        conn.sock.signalRepository.lidMapping.getPNsForLIDs(unknown),
        LID_LOOKUP_TIMEOUT_MS,
      );
      for (const mapping of mappings ?? []) this.resolver.learn(mapping.lid, mapping.pn);
      this.reemitContactsForMappings(mappings ?? []);
    } catch (error) {
      this.log.debug({ err: error }, "lid lookup failed");
    }
  }

  private mapMessages(messages: WAMessage[]): MappedMessage[] {
    const out: MappedMessage[] = [];
    for (const wa of messages) {
      if (!isConversationMessage(wa)) continue;
      const mapped = mapMessage(wa, this.mapContext());
      if (!mapped) continue;
      this.rememberRaw(mapped.chatJid, mapped.id, wa, { senderJid: mapped.senderJid, fromMe: mapped.fromMe });
      out.push(mapped);
    }
    return out;
  }

  private async onMessagesUpsert(conn: Connection, messages: WAMessage[], history: boolean): Promise<void> {
    await this.hydrateLids(
      conn,
      messages.flatMap((m) => [m.key.remoteJid, m.key.participant]),
    );
    // Reactions and protocol messages already become their own events (`messages.reaction`/`messages.update`).
    const mapped = this.mapMessages(messages);
    if (mapped.length > 0) this.emit({ type: "messages_upsert", messages: mapped, history });
  }

  private async onHistory(
    conn: Connection,
    history: BaileysEventMap["messaging-history.set"],
  ): Promise<void> {
    await this.hydrateLids(conn, [
      ...history.chats.map((c) => c.id),
      ...history.messages.flatMap((m) => [m.key.remoteJid, m.key.participant]),
    ]);
    this.onContacts(history.contacts);
    this.onChats(history.chats, false);
    const mapped = this.mapMessages(history.messages);
    if (mapped.length > 0) this.emit({ type: "messages_upsert", messages: mapped, history: true });
  }

  private onMessagesUpdate(updates: BaileysEventMap["messages.update"]): void {
    for (const update of updates) {
      const event = mapMessageUpdate(update, this.resolver);
      if (!event) continue;
      if (event.patch.deleted) this.forgetRaw(event.chatJid, event.id);
      this.emit(event);
    }
  }

  private onReactions(reactions: BaileysEventMap["messages.reaction"]): void {
    for (const { key, reaction } of reactions) {
      const chatJid = canonicalChat(key, this.resolver);
      const rawId = key.id;
      if (!chatJid || !rawId || !isSafeJid(chatJid)) continue;
      const id = toSafeMessageId(rawId);
      // The reaction key is sender text: only an emoji (or empty, which removes it) is accepted.
      const emoji = reaction.text ?? "";
      if (emoji !== "" && !isSafeReactionKey(emoji)) continue;
      const reactionKey: WAMessageKey | null | undefined = reaction.key;
      const senderRaw = reactionKey?.fromMe
        ? this.selfJid
        : (reactionKey?.participant ?? reactionKey?.remoteJid ?? null);
      const senderJid = senderRaw
        ? this.resolver.canonical(senderRaw, reactionKey?.participantAlt ?? reactionKey?.remoteJidAlt)
        : null;
      if (!senderJid) continue;
      if (!isSafeJid(senderJid)) continue;
      this.emit({ type: "reaction", chatJid, id, senderJid, emoji });
    }
  }

  private onChats(
    chats: BaileysEventMap["chats.upsert"] | BaileysEventMap["chats.update"],
    isUpdate: boolean,
  ): void {
    const patches: ChatPatch[] = [];
    for (const chat of chats) {
      const patch = mapChat(chat, this.resolver);
      if (!patch) continue;
      if (isUpdate && patch.unreadCount !== undefined) {
        this.emit({ type: "read_state", chatJid: patch.jid, unreadCount: patch.unreadCount });
        delete patch.unreadCount;
      }
      patches.push(patch);
    }
    if (patches.length > 0) this.emit({ type: "chats_upsert", chats: patches });
  }

  private onContacts(
    contacts: BaileysEventMap["contacts.upsert"] | BaileysEventMap["contacts.update"],
  ): void {
    const out: Contact[] = [];
    for (const raw of contacts) {
      if (!raw.id) continue;
      const mapped = mapContact(raw as Parameters<typeof mapContact>[0], this.resolver);
      if (!mapped) continue;
      // Partial events or ones with only a pushName (history) must not erase the saved name: always merge.
      const merged = mergeContact(this.contactCache.get(mapped.jid), mapped);
      this.contactCache.set(merged.jid, merged);
      out.push(merged);
    }
    if (out.length > 0) this.emit({ type: "contacts_upsert", contacts: out });
  }

  /**
   * Contacts that arrived under a LID with no phone number yet: when the mapping is learned later,
   * re-emits the contact under the canonical JID (phone number) so names and chat meet.
   */
  private reemitContactsForMappings(mappings: { lid: string; pn: string }[]): void {
    const out: Contact[] = [];
    for (const mapping of mappings) {
      const lidJid = stripDevice(mapping.lid);
      const cached = this.contactCache.get(lidJid);
      const pnJid = this.resolver.canonical(lidJid);
      if (!cached || pnJid === lidJid) continue;
      const merged = mergeContact(this.contactCache.get(pnJid), {
        ...cached,
        jid: pnJid,
        phone: jidToPhone(pnJid),
      });
      this.contactCache.set(pnJid, merged);
      out.push(merged);
    }
    if (out.length > 0) this.emit({ type: "contacts_upsert", contacts: out });
  }

  private onGroupsUpsert(groups: BaileysEventMap["groups.upsert"]): void {
    const infos = groups.map((group) => mapGroup(group, this.resolver));
    for (const info of infos) this.groupCache.set(info.jid, info);
    this.emitGroups(infos);
  }

  private emitGroups(infos: GroupInfo[]): void {
    if (infos.length === 0) return;
    this.emit({ type: "groups_upsert", groups: infos });
    this.emit({ type: "chats_upsert", chats: infos.map(mapNamedGroupChat) });
  }

  private async onGroupsUpdate(conn: Connection, updates: BaileysEventMap["groups.update"]): Promise<void> {
    const out: GroupInfo[] = [];
    for (const update of updates) {
      if (!update.id) continue;
      let base = this.groupCache.get(update.id);
      if (!base) {
        try {
          base = mapGroup(await conn.sock.groupMetadata(update.id), this.resolver);
        } catch (error) {
          this.log.debug({ err: error, group: maskJid(update.id) }, "could not fetch group for update");
          continue;
        }
      }
      const merged = mergeGroup(base, update, this.resolver);
      this.groupCache.set(merged.jid, merged);
      out.push(merged);
    }
    this.emitGroups(out);
  }

  /** On connect, loads the groups the account takes part in (names and participants). */
  private async seedGroups(conn: Connection): Promise<void> {
    try {
      const all = await conn.sock.groupFetchAllParticipating();
      if (!this.isCurrent(conn)) return;
      this.onGroupsUpsert(Object.values(all));
    } catch (error) {
      this.log.warn({ err: error }, "could not fetch participating groups");
    }
  }

  // ---------------------------------------------------------------------------
  // Commands
  // ---------------------------------------------------------------------------

  /** Open socket or `NOT_CONNECTED`/`LOGGED_OUT`. */
  private requireOpen(): WaSocket {
    if (this.state === "logged_out")
      throw new WaError("LOGGED_OUT", "The WhatsApp session was logged out; login again.");
    if (!this.conn || this.state !== "connected") {
      throw new WaError("NOT_CONNECTED", `WhatsApp is not connected (state: ${this.state}).`);
    }
    return this.conn.sock;
  }

  /** Runs an operation with the socket, translating errors (without leaking message content). */
  private async call<T>(operation: string, fn: (sock: WaSocket) => Promise<T>): Promise<T> {
    const sock = this.requireOpen();
    try {
      return await fn(sock);
    } catch (error) {
      throw this.toWaError(error, operation);
    }
  }

  private toWaError(error: unknown, operation: string): WaError {
    if (error instanceof WaError) return error;
    const statusCode = statusCodeOf(error);
    const errorName = error instanceof Error ? error.name : typeof error;
    this.log.warn({ operation, statusCode, errorName }, "baileys operation failed");
    if (statusCode === 401)
      return new WaError("LOGGED_OUT", "The WhatsApp session was logged out; login again.");
    if (statusCode === 428) {
      return new WaError("NOT_CONNECTED", "The WhatsApp connection is closed.", { operation, statusCode });
    }
    return new WaError("DRIVER_ERROR", `WhatsApp operation failed: ${operation}`, {
      operation,
      ...(statusCode !== undefined ? { statusCode } : {}),
      errorName,
    });
  }

  /** Baileys key for a message: the original (preserves LID/participant) or a reconstructed one. */
  private keyFor(chatJid: string, message: Pick<Message, "id" | "fromMe" | "senderJid">): WAMessageKey {
    const raw = this.lookupRaw(chatJid, message.id);
    if (raw) return raw.key;
    const isGroup = chatJid.endsWith(`@${GROUP_SERVER}`);
    return {
      remoteJid: chatJid,
      id: message.id,
      fromMe: message.fromMe,
      ...(isGroup && !message.fromMe && message.senderJid ? { participant: message.senderJid } : {}),
    };
  }

  private async finishSend(jid: string, sent: WAMessage | undefined): Promise<DriverSendResult> {
    if (!sent?.key.id) throw new WaError("DRIVER_ERROR", "WhatsApp did not return the sent message.");
    const id = toSafeMessageId(sent.key.id);
    this.rememberRaw(jid, id, sent, { senderJid: this.selfJid, fromMe: true });
    const seconds = Number(sent.messageTimestamp ?? 0);
    return { id, timestamp: seconds > 0 ? seconds * 1000 : Date.now() };
  }

  /**
   * Quoted message. Uses the original (LRU/store); if only the key survived (text), quotes with the real key and
   * empty content; if nothing exists, quotes by id only [unconfirmed on WA].
   */
  private quotedFor(jid: string, quotedId: string | undefined): WAMessage | undefined {
    if (!quotedId) return undefined;
    const raw = this.lookupRaw(jid, quotedId);
    if (raw?.message) return raw;
    return {
      key: raw?.key ?? { remoteJid: jid, id: quotedId, fromMe: false },
      message: { conversation: "" },
    };
  }

  async sendText(
    jid: string,
    text: string,
    opts?: DriverSendOptions & { quotedId?: string; mentions?: string[] },
  ): Promise<DriverSendResult> {
    const sent = await this.call("sendText", (sock) =>
      sock.sendMessage(
        jid,
        {
          text,
          ...(opts?.mentions?.length ? { mentions: opts.mentions } : {}),
          // `null` (not absent) tells the engine not to build a preview, so it never opens the link.
          ...(opts?.noLinkPreview ? { linkPreview: null } : {}),
        },
        { quoted: this.quotedFor(jid, opts?.quotedId), ...sendIdOption(opts) },
      ),
    );
    return this.finishSend(jid, sent);
  }

  /** Reads the whole file through the descriptor opened with O_NOFOLLOW; only accepts a regular file. */
  private async readMediaFile(path: string): Promise<Buffer> {
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
      const info = await handle.stat();
      if (!info.isFile()) throw new WaError("INVALID_INPUT", "Media path is not a regular file.");
      return await handle.readFile();
    } catch (error) {
      if (error instanceof WaError) throw error;
      throw new WaError("NOT_FOUND", "Media file not found or unreadable.");
    } finally {
      await handle?.close();
    }
  }

  /**
   * Media from a local file. Limitation: a voice note (`voice`) is sent as PTT `audio/ogg; codecs=opus`
   * WITHOUT conversion; the file must already be OGG/Opus, otherwise WhatsApp may not play it.
   */
  async sendMedia(
    jid: string,
    media: DriverMediaInput,
    opts?: DriverSendOptions & { quotedId?: string },
  ): Promise<DriverSendResult> {
    this.requireOpen();
    // Opens once with O_NOFOLLOW (never follows a symlink in the last component) and reads through the descriptor: the
    // content sent is that of the file opened here, not that of the path re-read later by Baileys. This narrows the
    // window between the service validation (`realpath` inside `mediaRoots`) and the read.
    const source = await this.readMediaFile(media.path);
    const fileName = media.fileName ?? basename(media.path);
    const mimetype = resolveMimetype(media.kind, fileName, media.mimetype);
    const content = (() => {
      switch (media.kind) {
        case "image":
          return { image: source, mimetype, ...(media.caption ? { caption: media.caption } : {}) };
        case "video":
          return { video: source, mimetype, ...(media.caption ? { caption: media.caption } : {}) };
        case "audio":
          return { audio: source, mimetype };
        case "voice":
          // Duration and waveform computed by whoever produced the audio (without them the wave comes out flat).
          return { audio: source, mimetype, ptt: true, ...voiceNoteExtras(media) };
        case "sticker":
          return { sticker: source, mimetype };
        case "document":
          return {
            document: source,
            mimetype,
            fileName,
            ...(media.caption ? { caption: media.caption } : {}),
          };
      }
    })();
    const sent = await this.call("sendMedia", (sock) =>
      sock.sendMessage(jid, content, { quoted: this.quotedFor(jid, opts?.quotedId), ...sendIdOption(opts) }),
    );
    return this.finishSend(jid, sent);
  }

  async sendLocation(
    jid: string,
    loc: { latitude: number; longitude: number; name?: string; address?: string },
    opts?: DriverSendOptions,
  ): Promise<DriverSendResult> {
    const sent = await this.call("sendLocation", (sock) =>
      sock.sendMessage(
        jid,
        {
          location: {
            degreesLatitude: loc.latitude,
            degreesLongitude: loc.longitude,
            ...(loc.name ? { name: loc.name } : {}),
            ...(loc.address ? { address: loc.address } : {}),
          },
        },
        sendIdOption(opts),
      ),
    );
    return this.finishSend(jid, sent);
  }

  async sendContacts(
    jid: string,
    contacts: { displayName: string; phone: string }[],
    opts?: DriverSendOptions,
  ): Promise<DriverSendResult> {
    const first = contacts[0];
    if (!first) throw new WaError("INVALID_INPUT", "At least one contact is required.");
    const sent = await this.call("sendContacts", (sock) =>
      sock.sendMessage(
        jid,
        {
          contacts: {
            displayName: contacts.length === 1 ? first.displayName : `${contacts.length} contacts`,
            contacts: contacts.map((c) => ({
              displayName: c.displayName,
              vcard: buildVCard(c.displayName, c.phone),
            })),
          },
        },
        sendIdOption(opts),
      ),
    );
    return this.finishSend(jid, sent);
  }

  async sendPoll(
    jid: string,
    poll: { question: string; options: string[]; multipleAnswers: boolean },
    opts?: DriverSendOptions,
  ): Promise<DriverSendResult> {
    const sent = await this.call("sendPoll", (sock) =>
      sock.sendMessage(
        jid,
        {
          poll: {
            name: poll.question,
            values: poll.options,
            selectableCount: poll.multipleAnswers ? poll.options.length : 1,
          },
        },
        sendIdOption(opts),
      ),
    );
    return this.finishSend(jid, sent);
  }

  /** Forwards using the original message (LRU or store); without it only plain text can be resent. */
  async forward(jid: string, message: Message, opts?: DriverSendOptions): Promise<DriverSendResult> {
    const raw = this.lookupFullRaw(message.chatJid, message.id);
    if (raw) {
      const sent = await this.call("forward", (sock) =>
        sock.sendMessage(jid, { forward: raw }, sendIdOption(opts)),
      );
      return this.finishSend(jid, sent);
    }
    if (message.kind === "text" && message.text) return this.sendText(jid, message.text, opts);
    throw new WaError(
      "NOT_FOUND",
      "The original message is no longer retained by the driver; it cannot be forwarded.",
    );
  }

  async edit(jid: string, messageId: string, text: string): Promise<void> {
    const key = this.keyFor(jid, { id: messageId, fromMe: true, senderJid: null });
    await this.call("edit", (sock) => sock.sendMessage(jid, { text, edit: { ...key, fromMe: true } }));
  }

  async deleteMessage(jid: string, message: Message, forEveryone: boolean): Promise<void> {
    const key = this.keyFor(jid, message);
    await this.call("deleteMessage", async (sock) => {
      if (forEveryone) {
        await sock.sendMessage(jid, { delete: key });
      } else {
        await sock.chatModify(
          { deleteForMe: { deleteMedia: false, key, timestamp: Math.floor(message.timestamp / 1000) } },
          jid,
        );
      }
    });
    this.forgetRaw(jid, message.id);
  }

  async react(jid: string, message: Message, emoji: string): Promise<void> {
    const key = this.keyFor(jid, message);
    await this.call("react", (sock) => sock.sendMessage(jid, { react: { text: emoji, key } }));
  }

  async markRead(jid: string, messages: Message[]): Promise<void> {
    const keys = messages.filter((m) => !m.fromMe).map((m) => this.keyFor(jid, m));
    if (keys.length === 0) return;
    await this.call("markRead", (sock) => sock.readMessages(keys));
  }

  async star(jid: string, message: Message, starred: boolean): Promise<void> {
    await this.call("star", (sock) =>
      sock.chatModify(
        {
          star: {
            messages: [{ id: this.keyFor(jid, message).id ?? message.id, fromMe: message.fromMe }],
            star: starred,
          },
        },
        jid,
      ),
    );
  }

  async pinChat(jid: string, pinned: boolean): Promise<void> {
    await this.call("pinChat", (sock) => sock.chatModify({ pin: pinned }, jid));
  }

  /** `untilMs` = instant (epoch ms) when the mute ends; null = unmute. */
  async muteChat(jid: string, untilMs: number | null): Promise<void> {
    await this.call("muteChat", (sock) => sock.chatModify({ mute: untilMs }, jid));
  }

  async archiveChat(jid: string, archived: boolean, lastMessages: Message[]): Promise<void> {
    if (lastMessages.length === 0) {
      throw new WaError("INVALID_INPUT", "archiveChat needs the chat's most recent messages.");
    }
    // Baileys expects messages from the most recent to the oldest.
    const ordered = [...lastMessages].sort((a, b) => b.timestamp - a.timestamp);
    await this.call("archiveChat", (sock) =>
      sock.chatModify(
        {
          archive: archived,
          lastMessages: ordered.map((m) => ({
            key: this.keyFor(jid, m),
            messageTimestamp: Math.floor(m.timestamp / 1000),
          })),
        },
        jid,
      ),
    );
  }

  async setTyping(jid: string, state: "composing" | "recording" | "paused"): Promise<void> {
    await this.call("setTyping", async (sock) => {
      if (state !== "paused" && !this.presenceSubscribed.has(jid)) {
        await sock.presenceSubscribe(jid);
        this.presenceSubscribed.add(jid);
      }
      await sock.sendPresenceUpdate(state, jid);
    });
  }

  /**
   * Downloads the media to `destDir` as `<chat-hash>-<id>.<ext>` (name derived only from safe characters,
   * without path traversal). Needs the original message (LRU or store; decryption keys).
   */
  async downloadMedia(
    message: Message,
    destDir: string,
    opts: { maxBytes?: number; timeoutMs?: number } = {},
  ): Promise<{ path: string; mimetype: string | null; sizeBytes: number }> {
    if (!message.media) throw new WaError("INVALID_INPUT", "The message has no media.");
    const raw = this.lookupFullRaw(message.chatJid, message.id);
    if (!raw) {
      throw new WaError(
        "NOT_FOUND",
        "The original message is no longer retained by the driver; media cannot be decrypted.",
      );
    }
    const dir = resolve(destDir || this.mediaDir || "");
    if (!destDir && !this.mediaDir) throw new WaError("INVALID_INPUT", "No destination directory for media.");
    const target = resolve(
      dir,
      buildMediaFileName(message.chatJid, message.id, message.media.mimetype, message.media.fileName),
    );
    if (!target.startsWith(dir + sep)) throw new WaError("INVALID_INPUT", "Unsafe media destination.");

    await mkdir(dir, { recursive: true, mode: DIR_MODE });
    const sock = this.requireOpen();
    const controller = new AbortController();
    const timeoutMs = opts.timeoutMs ?? DEFAULT_MEDIA_TIMEOUT_MS;
    const timer = setTimeout(() => controller.abort(new MediaTimeoutError(timeoutMs)), timeoutMs);
    try {
      const stream = await this.mediaDownloader(raw, sock);
      await pipeline(stream, byteCap(opts.maxBytes), createWriteStream(target, { mode: FILE_MODE }), {
        signal: controller.signal,
      });
    } catch (error) {
      await unlink(target).catch(() => undefined);
      const cause = controller.signal.reason instanceof MediaTimeoutError ? controller.signal.reason : error;
      if (cause instanceof MediaTooLargeError) {
        throw new WaError("INVALID_INPUT", cause.message, { maxBytes: opts.maxBytes });
      }
      if (cause instanceof MediaTimeoutError) throw new WaError("DRIVER_ERROR", cause.message);
      throw this.toWaError(error, "downloadMedia");
    } finally {
      clearTimeout(timer);
    }
    const info = await stat(target);
    return { path: target, mimetype: message.media.mimetype, sizeBytes: info.size };
  }

  async onWhatsApp(phones: string[]): Promise<{ phone: string; exists: boolean; jid: string | null }[]> {
    const wanted = phones.map((p) => phoneDigits(p));
    const results = await this.call("onWhatsApp", (sock) =>
      sock.onWhatsApp(...wanted.map((d) => phoneToJid(d))),
    );
    const found = (results ?? [])
      .filter((r) => r.exists)
      .map((r) => ({ jid: r.jid, digits: jidToPhone(r.jid) }));
    return phones.map((phone, index) => {
      const digits = wanted[index] ?? "";
      // WhatsApp may return the variant with/without the 9th digit (Brazil).
      const variants = new Set(brazilPhoneVariants(digits));
      const match = found.find((f) => f.digits !== null && variants.has(f.digits));
      return { phone, exists: match !== undefined, jid: match ? this.resolver.canonical(match.jid) : null };
    });
  }

  // --- groups ---------------------------------------------------------------

  async groupFetch(jid: string): Promise<GroupInfo> {
    const meta = await this.call("groupFetch", (sock) => sock.groupMetadata(jid));
    const info = mapGroup(meta, this.resolver);
    this.groupCache.set(info.jid, info);
    return info;
  }

  async groupCreate(subject: string, participantJids: string[]): Promise<GroupInfo> {
    const meta = await this.call("groupCreate", (sock) => sock.groupCreate(subject, participantJids));
    const info = mapGroup(meta, this.resolver);
    this.groupCache.set(info.jid, info);
    return info;
  }

  async groupParticipants(
    jid: string,
    participantJids: string[],
    action: "add" | "remove" | "promote" | "demote",
  ): Promise<void> {
    await this.call("groupParticipants", (sock) =>
      sock.groupParticipantsUpdate(jid, participantJids, action),
    );
    this.groupCache.delete(jid);
  }

  async groupUpdate(jid: string, patch: { subject?: string; description?: string }): Promise<void> {
    await this.call("groupUpdate", async (sock) => {
      if (patch.subject !== undefined) await sock.groupUpdateSubject(jid, patch.subject);
      if (patch.description !== undefined) await sock.groupUpdateDescription(jid, patch.description);
    });
    this.groupCache.delete(jid);
  }

  async groupLeave(jid: string): Promise<void> {
    await this.call("groupLeave", (sock) => sock.groupLeave(jid));
    this.groupCache.delete(jid);
  }

  async groupInviteCode(jid: string): Promise<string> {
    const code = await this.call("groupInviteCode", (sock) => sock.groupInviteCode(jid));
    if (!code) throw new WaError("DRIVER_ERROR", "WhatsApp returned no invite code (are you an admin?).");
    return code;
  }
}
