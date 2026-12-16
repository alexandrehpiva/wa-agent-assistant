/**
 * `WaService`: real implementation of `WaApi`. Connects the driver (WhatsApp), the store (SQLite) and the policy.
 *
 * Rules that hold for the whole service:
 *  - every write goes through `mutate`, which audits it (metadata only, NEVER message text);
 *  - send actions use the `send_` prefix in the audit `action`: that is what counts for the durable rate limit;
 *  - no raw driver object leaves this file: outputs are the types from `src/core`.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { chmod, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import QRCode from "qrcode";
import type {
  AssistantHost,
  GroupSendAction,
  GroupSendConfirmer,
  GroupSendPreview,
  HumanGate,
  InboundListener,
  LedgerPurpose,
  SelfChatSendEntry,
  SelfChatSendHook,
  SelfMediaInput,
  SelfSendLimiter,
  SelfVoiceInput,
} from "../core/agent-ports.js";
import { TTS_TMP_DIRNAME } from "../core/agent-ports.js";
import type {
  DownloadMediaResult,
  DraftInput,
  GroupCreateInput,
  GroupParticipantAction,
  ListChatsInput,
  ListMessagesInput,
  MessageTarget,
  NewMessagesInput,
  NewMessagesResult,
  Page,
  SearchMessagesInput,
  SendContactInput,
  SendLocationInput,
  SendMediaInput,
  SendPollInput,
  SendResult,
  SendTextInput,
  WaitForMessagesInput,
} from "../core/api.js";
import type { DriverEvent, DriverSendResult, WaDriver } from "../core/driver.js";
import type { EphemeralSecretLedger } from "../core/ephemeral-secret.js";
import {
  isJid,
  jidKind,
  jidToPhone,
  looksLikePhone,
  phoneDigits,
  phoneToJid,
  stripDevice,
} from "../core/jid.js";
import { sanitizeOutboundText } from "../core/sanitize-outbound.js";
import type { Store } from "../core/store.js";
import type {
  Alias,
  AuditEntry,
  Chat,
  ConnectionState,
  ConnectionStatus,
  Contact,
  Draft,
  GroupInfo,
  JidKind,
  LoginResult,
  Message,
  MessageKind,
  PolicyConfig,
} from "../core/types.js";
import { WaError } from "../core/types.js";
import { isSafeMessageId } from "../core/untrusted.js";
import { t, tn } from "../i18n/index.js";
import { currentActor, currentCallSignal, currentRunId } from "./actor-context.js";
import { ChatResolver, type ResolvedChat } from "./chat-resolver.js";
import {
  contactBody,
  createGroupBody,
  deleteBody,
  editBody,
  forwardBody,
  groupCardHash,
  groupLabel,
  groupUpdateBody,
  locationBody,
  mediaBody,
  normalizedName,
  oneLine,
  type PersonNameSource,
  participantsBody,
  personLine,
  pollBody,
  type ReplyContext,
  reactBody,
  sameNameWarning,
  textBody,
} from "./group-card.js";
import {
  GROUP_MEDIA_DIRNAME,
  isInsideSnapshotDir,
  type MediaSnapshot,
  removeSnapshot,
  snapshotMedia,
} from "./group-media-snapshot.js";
import {
  type ValidatedMedia,
  type ValidatedVoiceNote,
  validateMediaPath,
  validateVoiceNotePath,
} from "./media-guard.js";
import { Notifier } from "./notifier.js";
import {
  type Logger,
  noopLogger,
  type PolicyPort,
  type RpcTarget,
  type SendSlotPort,
  type ServicePaths,
} from "./ports.js";
import { VERSION } from "./version.js";

/** Display name for the owner's conversation with themselves. */
const SELF_CHAT_NAME = "You";
const DRAFT_TTL_MS = 15 * 60 * 1000;
const DEFAULT_WAIT_MS = 30_000;
const MAX_WAIT_MS = 55_000;
const DEFAULT_LOGIN_WAIT_MS = 15_000;
const PREVIEW_LENGTH = 300;
/** Maximum time to download a media file (the driver aborts and removes the partial file). */
const MEDIA_DOWNLOAD_TIMEOUT_MS = 60_000;

export interface WaServiceOptions {
  driver: WaDriver;
  store: Store;
  policy: PolicyPort;
  paths: ServicePaths;
  clock?: () => number;
  logger?: Logger;
  /**
   * Default audit actor when the call does not come from `runWithActor` (direct use, tests). Over the daemon
   * socket, the real actor (`cli` or `mcp`) arrives through `runWithActor`.
   */
  actor?: AuditEntry["actor"];
  /** How long `login` waits for the QR/pairing code, in ms. */
  loginWaitMs?: number;
  /** Generates pre-assigned message ids (sends to the own chat). Default: `3EB0` + hex, like Baileys. */
  messageIdFactory?: () => string;
  /**
   * Daemon human gate: required, for a human actor, on logout, aliases and draft confirmation.
   * Absent = no dialog (direct service use and tests).
   */
  humanGate?: Pick<HumanGate, "require">;
  /** Inbound secret screen (absent = none: path identical to before). */
  secretScreen?: InboundSecretScreen;
  /** `secret_scrubs` ledger (the `SqliteStore`). Without it a redelivery is not recognized and nothing is resumed. */
  scrubLedger?: SecretScrubLedger;
  /**
   * Ledger of ephemeral secret messages (ids and times only). Without it `sendSelfEphemeralText` refuses to send
   * (a message that could not be recognized when it echoes back, or deleted later, must not go out unredacted).
   */
  ephemeralLedger?: EphemeralSecretLedger;
  /** Waits between revoke attempts (tests inject short values). */
  scrubRetryDelaysMs?: readonly number[];
  /** Called once when the attempts run out (the owner has to delete by hand). Receives ids only. */
  onScrubExhausted?: (claimed: ClaimedSecret) => void;
}

/** Message claimed by the secret screen: ids only, never the text. */
export interface ClaimedSecret {
  chatJid: string;
  id: string;
}

/**
 * Inbound secret screen. Runs synchronously BEFORE any write.
 * By default the service has no screen (path identical to before). The module that implements it receives the
 * text only inside `partition`/`claimsUpdate` and returns ids; the service never stores or logs the text.
 */
export interface InboundSecretScreen {
  /** Splits the batch: `pass` follows the normal path; `claimed` is never written. `selfJid` is null before connecting. */
  partition(
    messages: readonly Omit<Message, "seq">[],
    selfJid: string | null,
  ): { pass: Omit<Message, "seq">[]; claimed: ClaimedSecret[] };
  /** True if an edit (`message_update` with text) becomes a secret: the patch is not applied. */
  claimsUpdate(update: { chatJid: string; id: string; text: string }, selfJid: string | null): boolean;
}

export type SecretScrubLedgerState = "pending" | "revoked" | "failed";

export interface SecretScrubLedgerRow {
  chatJid: string;
  messageId: string;
  state: SecretScrubLedgerState;
  attempts: number;
}

/** `secret_scrubs` ledger of the main store (ids and state only). `SqliteStore` implements it. */
export interface SecretScrubLedger {
  recordSecretScrub(chatJid: string, messageId: string, receivedAt: number): boolean;
  getSecretScrub(chatJid: string, messageId: string): SecretScrubLedgerRow | null;
  updateSecretScrub(
    chatJid: string,
    messageId: string,
    patch: { state: SecretScrubLedgerState; attempts: number; nextAttemptAt: number | null },
  ): void;
  listPendingSecretScrubs(): SecretScrubLedgerRow[];
  purgeMessage(chatJid: string, id: string): void;
}

/** Received reaction, with the target message (the owner's hook: react to approve). */
export interface ReactionHookEvent {
  chatJid: string;
  /** Id of the message that received the reaction. */
  messageId: string;
  senderJid: string;
  /** Empty = reaction removed. */
  emoji: string;
  receivedAt: number;
}

export type ReactionHook = (event: ReactionHookEvent) => void;

/** Waits between revoke attempts (adds up to about 28 minutes, close to a 30-minute target). */
const DEFAULT_SCRUB_RETRY_DELAYS_MS: readonly number[] = [1_000, 5_000, 30_000, 120_000, 600_000, 900_000];

/** Maximum size of an assistant reply (the `ReplySender` already splits into smaller parts). */
const MAX_SELF_TEXT_CHARS = 20_000;

/** Maximum size of an assistant voice note (the WhatsApp audio limit is 16 MB). */
const MAX_SELF_VOICE_BYTES = 16 * 1024 * 1024;
/** Maximum declared duration of a note (TTS parts are up to 5 min; headroom for configuration). */
const MAX_SELF_VOICE_SECONDS = 3600;
const MAX_SELF_VOICE_WAVEFORM_POINTS = 64;
const VOICE_NOTE_MIME = "audio/ogg; codecs=opus";

/** WhatsApp Web style id (`3EB0` + 32 uppercase hex), inside the safe charset. */
function defaultMessageId(): string {
  return `3EB0${randomBytes(16).toString("hex").toUpperCase()}`;
}

/** Mutable context of an audited write. */
interface AuditContext {
  chatJid: string | null;
  detail: string | null;
  outcome: "ok" | "dry_run";
  /** Name of the audited action (filled in by `mutate`). */
  action: string;
  /** `pending` row already written before sending; `mutate` finalizes it instead of inserting another. */
  pendingId?: number;
  /** Acquired send slots: only released after the audit has been written (see `mutate`). */
  slots?: SendSlotPort[];
}

/** Send already validated and ready to deliver. */
interface PreparedSend {
  draftInput: DraftInput;
  jid: string;
  kind: Draft["kind"];
  /** Metadata for the audit (no text). */
  detail: string;
  /** Readable preview for the owner to confirm a draft (contains the text: lives only in the draft). */
  preview: string;
  /** Local name of the destination (third-party text), for the group card. */
  chatName: string | null;
  /**
   * Content of the group card, built only when the destination is a group with confirmation on. Throws
   * `INVALID_INPUT` if a text written by the requester does not appear identically in the owner's chat.
   */
  cardBody(): string;
  /**
   * Content bound to the card hash (default: `draftInput`). Media: the private copy and the sha256 of the bytes;
   * forward: source conversation and message.
   */
  cardPayload?: unknown;
  /** Media shown to the owner before the card. */
  cardPreview?: GroupSendPreview;
  /** Removes what the preparation created (the private copy of the media). Always called, sent or not. */
  cleanup?(): Promise<void>;
  /** `messageId` is only filled in for sends to the own chat (pre-assigned for the ledger). */
  execute(messageId?: string): Promise<DriverSendResult>;
  toMessage(result: DriverSendResult): Omit<Message, "seq">;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** Opaque cursor: parts separated by `|`, in base64url. */
function encodeCursor(parts: string[]): string {
  return Buffer.from(parts.join("|")).toString("base64url");
}

/** Decodes a two-part cursor; the first `numeric` parts must be integers. */
function decodeCursor(cursor: string, numeric: 1 | 2): [string, string] {
  const parts = Buffer.from(cursor, "base64url").toString("utf8").split("|");
  const [first, second] = parts;
  const valid =
    parts.length === 2 &&
    first !== undefined &&
    second !== undefined &&
    /^\d+$/.test(first) &&
    (numeric === 1 || /^\d+$/.test(second));
  if (!valid) throw new WaError("INVALID_INPUT", t("misc.waService.cursorInvalid"));
  return [first, second];
}

/** Group admin step: card, input bound to the hash, and the execution. */
interface GroupAdminStep {
  card(): string;
  payload: Record<string, unknown>;
  execute(): Promise<void>;
}

const GROUP_ADMIN_ACTIONS: Readonly<
  Record<"send_group_participants" | "send_group_update" | "send_group_leave", GroupSendAction>
> = {
  send_group_participants: "group_participants",
  send_group_update: "group_update",
  send_group_leave: "group_leave",
};

/** Catalog key of the refusal text of each reason: the text is resolved in the owner's language when it is thrown. */
const GROUP_REFUSAL_KEY = {
  unattended: "misc.waService.groupRefusal.unattended",
  too_many_pending: "misc.waService.groupRefusal.tooManyPending",
  card_not_sent: "misc.waService.groupRefusal.cardNotSent",
  preview_not_sent: "misc.waService.groupRefusal.previewNotSent",
} as const;

/** Card action of a send delivered by `deliver` (the draft uses the content kind). */
function groupActionOf(auditAction: string, kind: Draft["kind"]): GroupSendAction {
  if (auditAction === "send_forward") return "send_forward";
  switch (kind) {
    case "media":
      return "send_media";
    case "location":
      return "send_location";
    case "contact":
      return "send_contact";
    case "poll":
      return "send_poll";
    default:
      return "send_text";
  }
}

/** Send options with only `messageId`; `undefined` when there is no pre-assigned id (call identical to before). */
function idOpts(messageId: string | undefined): { messageId: string } | undefined {
  return messageId ? { messageId } : undefined;
}

function emptyMessage(
  base: Pick<Message, "id" | "chatJid" | "senderJid" | "senderName" | "timestamp" | "kind">,
) {
  return {
    ...base,
    fromMe: true,
    text: null,
    quotedMessageId: null,
    media: null,
    starred: false,
    edited: false,
    deleted: false,
    reactions: {},
    forwarded: false,
  } satisfies Omit<Message, "seq">;
}

export class WaService implements RpcTarget, AssistantHost {
  private readonly driver: WaDriver;
  private readonly store: Store;
  private readonly policy: PolicyPort;
  private readonly paths: ServicePaths;
  private readonly now: () => number;
  private readonly log: Logger;
  private readonly defaultActor: AuditEntry["actor"];
  private readonly loginWaitMs: number;
  private readonly resolver: ChatResolver;
  private readonly unsubscribe: () => void;
  private readonly changes = new Notifier();
  private readonly messageIdFactory: () => string;
  private readonly inboundListeners = new Set<InboundListener>();
  private readonly selfChatHooks = new Set<SelfChatSendHook>();
  /** Chats (groups of the group assistant) whose sends also go through the outbound ledger before the driver. */
  private ledgerChats: ReadonlySet<string> = new Set();
  private selfSendLimiter: SelfSendLimiter | null = null;
  /** With the assistant on, it is the only listener of the own chat (see `setSelfChatRouted`). */
  private selfChatRouted = false;
  private readonly humanGate: Pick<HumanGate, "require"> | null;
  private secretScreen: InboundSecretScreen | null;
  private readonly scrubLedger: SecretScrubLedger | null;
  private readonly ephemeralLedger: EphemeralSecretLedger | null;
  private readonly scrubRetryDelaysMs: readonly number[];
  private readonly onScrubExhausted: ((claimed: ClaimedSecret) => void) | null;
  private readonly scrubsInFlight = new Set<string>();
  private readonly scrubTimers = new Set<NodeJS.Timeout>();
  private readonly reactionHooks = new Set<ReactionHook>();
  /** Group send confirmation card (turned on by the assistant). Without it, groups are denied. */
  private groupConfirmer: GroupSendConfirmer | null = null;

  private state: ConnectionState = "stopped";
  private accountJid: string | null = null;
  private accountLid: string | null = null;
  private accountName: string | null = null;
  private lastConnectedAt: number | null = null;
  private lastDisconnectReason: string | null = null;
  private qr: string | null = null;
  private pairingCode: string | null = null;

  constructor(options: WaServiceOptions) {
    this.driver = options.driver;
    this.store = options.store;
    this.policy = options.policy;
    this.paths = options.paths;
    this.now = options.clock ?? Date.now;
    this.log = options.logger ?? noopLogger;
    this.defaultActor = options.actor ?? "daemon";
    this.loginWaitMs = options.loginWaitMs ?? DEFAULT_LOGIN_WAIT_MS;
    this.messageIdFactory = options.messageIdFactory ?? defaultMessageId;
    this.humanGate = options.humanGate ?? null;
    this.secretScreen = options.secretScreen ?? null;
    this.scrubLedger = options.scrubLedger ?? null;
    this.ephemeralLedger = options.ephemeralLedger ?? null;
    this.scrubRetryDelaysMs = options.scrubRetryDelaysMs ?? DEFAULT_SCRUB_RETRY_DELAYS_MS;
    this.onScrubExhausted = options.onScrubExhausted ?? null;
    this.resolver = new ChatResolver(this.store, this.driver);
    this.unsubscribe = this.driver.onEvent((event) => this.handleEvent(event));
  }

  // --- lifecycle -------------------------------------------------------

  /** Starts the driver. Without a saved session it goes to `awaiting_login`. */
  async start(): Promise<void> {
    await this.callDriver(() => this.driver.start());
  }

  /** Stops the driver without deleting the session and drops the event subscription. */
  async stop(): Promise<void> {
    this.unsubscribe();
    for (const timer of this.scrubTimers) clearTimeout(timer);
    this.scrubTimers.clear();
    await this.driver.stop();
    this.state = "stopped";
    this.changes.notify();
  }

  // --- driver events -----------------------------------------------------

  private handleEvent(event: DriverEvent): void {
    try {
      this.applyEvent(event);
    } catch (error) {
      this.log.error(
        { err: error instanceof Error ? error.message : String(error), event: event.type },
        "driver event failed",
      );
    }
  }

  private applyEvent(event: DriverEvent): void {
    switch (event.type) {
      case "connection":
        this.state = event.state;
        if (event.reason !== undefined) this.lastDisconnectReason = event.reason;
        if (event.accountJid) this.accountJid = stripDevice(event.accountJid);
        if (event.accountLid) this.accountLid = stripDevice(event.accountLid);
        if (event.accountName) this.accountName = event.accountName;
        if (event.state === "connected") {
          this.lastConnectedAt = this.now();
          this.qr = null;
          this.pairingCode = null;
          void rm(this.paths.qrPngPath, { force: true });
        }
        if (event.state === "logged_out" || event.state === "stopped") {
          this.qr = null;
          this.pairingCode = null;
        }
        break;
      case "qr":
        this.qr = event.qr;
        if (this.state !== "connected") this.state = "awaiting_login";
        // WhatsApp renews the QR about every 20s: keep the PNG always holding the current QR.
        void this.writeQrPng(event.qr).catch((error: unknown) => {
          this.log.warn({ err: error }, "failed to refresh qr png");
        });
        break;
      case "pairing_code":
        this.pairingCode = event.code;
        if (this.state !== "connected") this.state = "awaiting_login";
        break;
      case "chats_upsert":
        this.store.upsertChats(event.chats);
        break;
      case "contacts_upsert":
        this.store.upsertContacts(event.contacts);
        break;
      case "groups_upsert":
        this.store.upsertGroups(event.groups);
        break;
      case "messages_upsert":
        // The screen runs before the first write: what it claims never reaches any table.
        this.persistMessages(this.screenInbound(event.messages), event.history);
        break;
      case "message_update":
        if (this.screenUpdate(event)) break;
        this.store.patchMessage(event.chatJid, event.id, event.patch);
        break;
      case "reaction":
        this.store.applyReaction(event.chatJid, event.id, event.senderJid, event.emoji);
        this.runReactionHooks(event);
        break;
      case "read_state":
        this.store.upsertChats([{ jid: event.chatJid, unreadCount: event.unreadCount }]);
        break;
    }
    this.changes.notify();
  }

  /**
   * The pushName that comes with a message feeds the sender's contact (including group participants).
   * The store only fills `push_name`; saved and verified names are never touched.
   */
  private recordSenderNames(messages: Omit<Message, "seq">[]): void {
    const contacts = new Map<string, Contact>();
    for (const m of messages) {
      if (m.fromMe || !m.senderJid || !m.senderName) continue;
      const kind = jidKind(m.senderJid);
      if (kind !== "user" && kind !== "lid") continue;
      contacts.set(m.senderJid, {
        jid: m.senderJid,
        phone: jidToPhone(m.senderJid),
        name: null,
        pushName: m.senderName,
        isBusiness: false,
      });
    }
    if (contacts.size > 0) this.store.upsertContacts([...contacts.values()]);
  }

  // --- inbound secret screen -------------------------------------------------

  /** Installs (or removes) the screen after construction; the daemon composition creates it before the driver. */
  setSecretScreen(screen: InboundSecretScreen | null): void {
    this.secretScreen = screen;
  }

  /**
   * Screening runs synchronously in a single tick. Without a screen it returns the SAME array.
   * A redelivery of an already-claimed id (reconnect, history) does not even reach the screen: it only ensures revocation.
   * A screen failure fails closed for the own chat: the owner's text messages are left out of this round
   * (and the error is logged without text), because writing them could leak a secret.
   */
  private screenInbound(incoming: Omit<Message, "seq">[]): Omit<Message, "seq">[] {
    const messages = this.dropEphemeralSecrets(incoming);
    const screen = this.secretScreen;
    if (!screen) return messages;
    const selfJid = this.accountJid;
    const claimed: ClaimedSecret[] = [];
    const fresh: Omit<Message, "seq">[] = [];
    for (const message of messages) {
      const known = this.scrubLedger?.getSecretScrub(message.chatJid, message.id) ?? null;
      if (known) {
        claimed.push({ chatJid: message.chatJid, id: message.id });
        continue;
      }
      fresh.push(message);
    }
    let pass = fresh;
    try {
      const result = screen.partition(fresh, selfJid);
      pass = result.pass;
      claimed.push(...result.claimed);
    } catch (error) {
      this.log.error(
        { err: error instanceof Error ? error.message : String(error) },
        "secret screen failed; self chat text messages were withheld",
      );
      pass = fresh.filter((m) => !(m.fromMe && m.kind === "text" && this.isSelfChat(m.chatJid)));
    }
    for (const item of claimed) this.scrubClaimed(item);
    return pass;
  }

  /**
   * The echo (or a redelivery after a reconnect) of an ephemeral secret message is never written: not to `messages`,
   * not to the chat preview, not to the listeners. The engine's in-RAM copy of the content is wiped too. Runs with
   * or without a secret screen.
   */
  private dropEphemeralSecrets(messages: Omit<Message, "seq">[]): Omit<Message, "seq">[] {
    const ledger = this.ephemeralLedger;
    if (!ledger) return messages;
    let kept: Omit<Message, "seq">[] | null = null;
    for (const [index, message] of messages.entries()) {
      if (!ledger.hasEphemeralSecret(message.chatJid, message.id)) {
        kept?.push(message);
        continue;
      }
      kept ??= messages.slice(0, index);
      this.scrubEphemeralRaw(message.chatJid, message.id);
    }
    return kept ?? messages;
  }

  private scrubEphemeralRaw(chatJid: string, id: string): void {
    try {
      this.driver.scrubRaw(chatJid, id);
    } catch (error) {
      this.log.warn({ err: error instanceof Error ? error.message : String(error) }, "scrubRaw failed");
    }
  }

  /** `message_update`: returns true when the event must NOT be applied (claimed id, or the edit becomes a secret). */
  private screenUpdate(event: Extract<DriverEvent, { type: "message_update" }>): boolean {
    if (this.ephemeralLedger?.hasEphemeralSecret(event.chatJid, event.id)) {
      this.scrubEphemeralRaw(event.chatJid, event.id);
      return true;
    }
    const screen = this.secretScreen;
    if (!screen) return false;
    const known = this.scrubLedger?.getSecretScrub(event.chatJid, event.id) ?? null;
    if (known) {
      this.scrubClaimed({ chatJid: event.chatJid, id: event.id });
      return true;
    }
    const text = event.patch.text;
    if (typeof text !== "string") return false;
    let claims = false;
    try {
      claims = screen.claimsUpdate({ chatJid: event.chatJid, id: event.id, text }, this.accountJid);
    } catch (error) {
      this.log.error(
        { err: error instanceof Error ? error.message : String(error) },
        "secret screen failed on an edit; the edit was not applied",
      );
      claims = this.isSelfChat(event.chatJid);
    }
    if (!claims) return false;
    // The old row (the text from before the edit) is purged too: nothing of this message stays in the store.
    this.scrubLedger?.purgeMessage(event.chatJid, event.id);
    this.scrubClaimed({ chatJid: event.chatJid, id: event.id });
    return true;
  }

  /** Records (ids only), clears the driver's in-RAM copy and starts the asynchronous revocation. */
  private scrubClaimed(item: ClaimedSecret): void {
    const ledger = this.scrubLedger;
    const isNew = ledger?.recordSecretScrub(item.chatJid, item.id, this.now()) ?? true;
    const row = ledger?.getSecretScrub(item.chatJid, item.id) ?? null;
    try {
      this.driver.scrubRaw(item.chatJid, item.id);
    } catch (error) {
      this.log.warn({ err: error instanceof Error ? error.message : String(error) }, "scrubRaw failed");
    }
    if (row && row.state === "revoked") return;
    if (!isNew && row?.state === "failed")
      ledger?.updateSecretScrub(item.chatJid, item.id, {
        state: "pending",
        attempts: 0,
        nextAttemptAt: null,
      });
    this.startRevoke(item, !isNew && row?.state === "pending" ? row.attempts : 0);
  }

  private startRevoke(item: ClaimedSecret, attempts: number): void {
    const key = `${item.chatJid}|${item.id}`;
    if (this.scrubsInFlight.has(key)) return;
    this.scrubsInFlight.add(key);
    void this.revokeLoop(item, attempts).finally(() => this.scrubsInFlight.delete(key));
  }

  private async revokeLoop(item: ClaimedSecret, startAttempts: number): Promise<void> {
    let attempts = startAttempts;
    for (;;) {
      attempts += 1;
      try {
        await this.revokeOwnSelfMessage(item.id, attempts);
        this.scrubLedger?.updateSecretScrub(item.chatJid, item.id, {
          state: "revoked",
          attempts,
          nextAttemptAt: null,
        });
        this.scrubLedger?.purgeMessage(item.chatJid, item.id);
        return;
      } catch {
        // `revokeOwnSelfMessage` already audited the outcome; here we only decide the next attempt.
      }
      const delay = this.scrubRetryDelaysMs[attempts - 1];
      if (delay === undefined) {
        this.scrubLedger?.updateSecretScrub(item.chatJid, item.id, {
          state: "failed",
          attempts,
          nextAttemptAt: null,
        });
        try {
          this.onScrubExhausted?.(item);
        } catch (error) {
          this.log.error(
            { err: error instanceof Error ? error.message : String(error) },
            "scrub exhausted callback failed",
          );
        }
        return;
      }
      this.scrubLedger?.updateSecretScrub(item.chatJid, item.id, {
        state: "pending",
        attempts,
        nextAttemptAt: this.now() + delay,
      });
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.scrubTimers.delete(timer);
          resolve();
        }, delay);
        timer.unref?.();
        this.scrubTimers.add(timer);
      });
    }
  }

  /** After a restart, resumes the removals left `pending` in the ledger. Internal use (daemon composition). */
  resumePendingScrubs(): number {
    const rows = this.scrubLedger?.listPendingSecretScrubs() ?? [];
    for (const row of rows) this.startRevoke({ chatJid: row.chatJid, id: row.messageId }, row.attempts);
    return rows.length;
  }

  /**
   * INTERNAL (outside `WaApi`, RPC routes and MCP tools): revokes for everyone a message of the owner in their own
   * chat. Ignores mode, allowlist and dry-run: it removes data from the owner's own chat and sends nothing to a
   * third party. Does not require a row in `messages` (the claimed message was never stored): the driver uses the
   * key of the original received message, when it is still cached. Audits `secret_scrub` with the outcome only.
   */
  async revokeOwnSelfMessage(messageId: string, attempt = 1): Promise<{ ok: true }> {
    const ctx: AuditContext = {
      action: "",
      chatJid: this.accountJid,
      detail: `attempt=${attempt}`,
      outcome: "ok",
    };
    return this.mutate("secret_scrub", ctx, async () => {
      const selfJid = this.accountJid;
      if (!selfJid) {
        throw new WaError("NOT_CONNECTED", t("misc.waService.ownAccountUnknown"));
      }
      ctx.chatJid = selfJid;
      this.requireConnected();
      const stub: Message = {
        id: messageId,
        chatJid: selfJid,
        senderJid: selfJid,
        senderName: null,
        fromMe: true,
        timestamp: this.now(),
        kind: "text",
        text: null,
        quotedMessageId: null,
        forwarded: false,
        media: null,
        starred: false,
        edited: false,
        deleted: false,
        reactions: {},
        seq: 0,
      };
      await this.callDriver(() => this.driver.deleteMessage(selfJid, stub, true));
      return { ok: true } as const;
    });
  }

  /**
   * INTERNAL (outside `WaApi`, RPC routes and MCP tools; the assistant reaches it only through its own restricted
   * tool): removes ONE stored message of the owner from their own chat, on their side only (`deleteForMe`). It never
   * revokes for anyone, so nothing reaches a third party: mode, allowlist and dry-run do not apply, like
   * `revokeOwnSelfMessage`. The message must exist in the store and be the account's own (`fromMe`). Audits
   * `owner_self_delete` with the kind only (never text or file name). Returns the stored message for the caller's report.
   */
  async deleteOwnSelfMessage(messageId: string): Promise<Message> {
    const ctx: AuditContext = { action: "", chatJid: this.accountJid, detail: null, outcome: "ok" };
    return this.mutate("owner_self_delete", ctx, async () => {
      const selfJid = this.accountJid;
      if (!selfJid) throw new WaError("NOT_CONNECTED", t("misc.waService.ownAccountUnknown"));
      ctx.chatJid = selfJid;
      this.requireConnected();
      const message = this.requireMessage(selfJid, messageId);
      if (!message.fromMe) {
        throw new WaError("INVALID_INPUT", t("misc.waService.notOwnMessage", { id: messageId }));
      }
      ctx.detail = `kind=${message.kind}`;
      await this.callDriver(() => this.driver.deleteMessage(selfJid, message, false));
      this.store.patchMessage(selfJid, message.id, { deleted: true });
      return message;
    });
  }

  // --- reaction hook ---------------------------------------------------------

  /** Registers a reaction listener (default: none). Receives the id of the target message. */
  onReaction(hook: ReactionHook): () => void {
    this.reactionHooks.add(hook);
    return () => this.reactionHooks.delete(hook);
  }

  private runReactionHooks(event: Extract<DriverEvent, { type: "reaction" }>): void {
    if (this.reactionHooks.size === 0) return;
    const receivedAt = this.now();
    for (const hook of [...this.reactionHooks]) {
      try {
        hook({
          chatJid: event.chatJid,
          messageId: event.id,
          senderJid: event.senderJid,
          emoji: event.emoji,
          receivedAt,
        });
      } catch (error) {
        this.log.error(
          { err: error instanceof Error ? error.message : String(error) },
          "reaction hook failed",
        );
      }
    }
  }

  private persistMessages(messages: Omit<Message, "seq">[], history: boolean): void {
    if (messages.length === 0) return;
    const stored = this.store.upsertMessages(messages, { history });
    this.recordSenderNames(messages);
    this.notifyInbound(stored, history);
    const newest = new Map<string, Message>();
    for (const message of stored) {
      const current = newest.get(message.chatJid);
      if (!current || message.timestamp > current.timestamp) newest.set(message.chatJid, message);
    }
    for (const message of newest.values()) {
      const chat = this.store.getChat(message.chatJid);
      if (chat && chat.lastMessageAt !== null && chat.lastMessageAt >= message.timestamp) continue;
      this.store.upsertChats([
        {
          jid: message.chatJid,
          kind: jidKind(message.chatJid),
          lastMessageAt: message.timestamp,
          lastMessagePreview: truncate(message.text ?? `[${message.kind}]`, 80),
        },
      ]);
    }
  }

  // --- assistant seams (AssistantHost) ---------------------------------------

  onInbound(listener: InboundListener): () => void {
    this.inboundListeners.add(listener);
    return () => this.inboundListeners.delete(listener);
  }

  setOutboundLedgerChats(jids: ReadonlySet<string>): void {
    this.ledgerChats = new Set([...jids].map((jid) => jid.toLowerCase()));
  }

  registerSelfChatSend(hook: SelfChatSendHook): () => void {
    this.selfChatHooks.add(hook);
    return () => this.selfChatHooks.delete(hook);
  }

  setSelfSendLimiter(limiter: SelfSendLimiter | null): void {
    this.selfSendLimiter = limiter;
  }

  setGroupSendConfirmer(confirmer: GroupSendConfirmer | null): void {
    this.groupConfirmer = confirmer;
  }

  /**
   * While the assistant runs, it is the only router of the own chat. `wait`/`new` called from outside (CLI, MCP of
   * other sessions) stop returning messages from that chat; the owner's requests reach the sessions through the
   * inbox, after the assistant picks the destination. Reading the history (`messages`) stays free.
   */
  setSelfChatRouted(on: boolean): void {
    this.selfChatRouted = on;
  }

  /** JID of the own chat to hide from `wait`/`new` in this call, or `null` when nothing is hidden. */
  private hiddenSelfChat(): string | null {
    if (!this.selfChatRouted || this.accountJid === null) return null;
    const actor = this.actorKind();
    return actor === "cli" || actor === "mcp" ? this.accountJid : null;
  }

  selfJid(): string | null {
    return this.accountJid;
  }

  /** The account's own LID (`...@lid`), when WhatsApp reported it on connection; otherwise `null`. */
  selfLid(): string | null {
    return this.accountLid;
  }

  /** Profile name of the account itself, when known. */
  selfName(): string | null {
    return this.accountName;
  }

  /** The own chat is the one with the account's JID (same rule as `presentChat`). */
  private isSelfChat(jid: string): boolean {
    return this.accountJid !== null && jid === this.accountJid;
  }

  /** Ledger purpose for a generic send to the own chat, depending on the actor. */
  private ledgerPurposeForActor(): LedgerPurpose {
    const actor = this.actorKind();
    if (actor === "cli") return "cli_send";
    if (actor === "mcp" || actor === "assistant") return "mcp_send";
    return "other";
  }

  /** A failure of any hook aborts the send (fail closed): without the ledger, the echo could become a trigger. */
  private runSelfChatHooks(entry: SelfChatSendEntry): void {
    try {
      for (const hook of this.selfChatHooks) hook(entry);
    } catch (error) {
      this.log.error(
        { err: error instanceof Error ? error.message : String(error) },
        "self chat ledger hook failed; send aborted",
      );
      throw new WaError("INTERNAL", t("misc.waService.ledgerUnavailable"));
    }
  }

  private notifyInbound(messages: Message[], history: boolean): void {
    if (this.inboundListeners.size === 0) return;
    const receivedAt = this.now();
    for (const message of messages) {
      for (const listener of [...this.inboundListeners]) {
        try {
          listener({ message, history, receivedAt });
        } catch (error) {
          this.log.error(
            { err: error instanceof Error ? error.message : String(error) },
            "inbound listener failed",
          );
        }
      }
    }
  }

  /**
   * The assistant's only send path: always the own chat, never another destination. It skips the policy mode and
   * allowlist (the destination is fixed), but honors dry-run, uses its own limiter and audits as `assistant_reply`
   * (an action that does not start with `send`, so it does not consume the third-party limit).
   * Order: `pending` audit, ledger, driver (the ledger always comes BEFORE the driver).
   */
  async sendSelfText(input: {
    text: string;
    messageId: string;
    purpose?: LedgerPurpose;
    quotedId?: string;
  }): Promise<{ id: string; timestamp: number; outcome?: "sent" | "dry_run" }> {
    // Last line of defense: all text for the owner leaves without robot emoji, French quotes, em dash or invisibles.
    input = { ...input, text: sanitizeOutboundText(input.text) };
    if (input.text.trim() === "") throw new WaError("INVALID_INPUT", t("misc.waService.textEmpty"));
    if (input.text.length > MAX_SELF_TEXT_CHARS)
      throw new WaError("INVALID_INPUT", t("misc.waService.textTooLong", { max: MAX_SELF_TEXT_CHARS }));
    if (!isSafeMessageId(input.messageId))
      throw new WaError("INVALID_INPUT", t("misc.waService.messageIdUnsafe"));
    const selfJid = this.accountJid;
    if (selfJid === null) {
      throw new WaError("NOT_CONNECTED", t("misc.waService.ownAccountNotConnected"));
    }
    const detail = `textLength=${input.text.length}`;
    const audit = this.selfChatAudit("assistant_reply", selfJid);
    try {
      this.requireConnected();
      this.selfSendLimiter?.check();
    } catch (error) {
      const denied = error instanceof WaError && error.code === "RATE_LIMITED";
      audit(denied ? "denied" : "error", `code=${error instanceof WaError ? error.code : "INTERNAL"}`);
      throw error;
    }
    if (this.policy.isDryRun()) {
      audit("dry_run", detail);
      return { id: input.messageId, timestamp: this.now(), outcome: "dry_run" };
    }
    const pendingId = this.selfChatPendingAudit("assistant_reply", selfJid, detail);
    try {
      this.runSelfChatHooks({
        messageId: input.messageId,
        chatJid: selfJid,
        purpose: input.purpose ?? "reply",
      });
      const sent = await this.callDriver(() =>
        this.driver.sendText(selfJid, input.text, {
          messageId: input.messageId,
          // A quote the daemon cannot find is dropped: the reply still goes out.
          ...(input.quotedId !== undefined &&
          isSafeMessageId(input.quotedId) &&
          this.store.getMessage(selfJid, input.quotedId)
            ? { quotedId: input.quotedId }
            : {}),
        }),
      );
      if (!this.store.getMessage(selfJid, sent.id)) {
        this.store.upsertMessages([
          {
            ...emptyMessage({
              id: sent.id,
              chatJid: selfJid,
              senderJid: this.accountJid,
              senderName: this.accountName,
              timestamp: sent.timestamp,
              kind: "text",
            }),
            text: input.text,
          },
        ]);
      }
      audit("ok", detail, pendingId);
      return { id: sent.id, timestamp: sent.timestamp, outcome: "sent" };
    } catch (error) {
      audit("error", `code=${error instanceof WaError ? error.code : "INTERNAL"} ${detail}`, pendingId);
      throw error;
    }
  }

  /**
   * INTERNAL (outside `WaApi`, RPC routes and MCP tools): sends to the own chat a message that is NOT redacted (a
   * one-time login link) and that the caller deletes for everyone at `expiresAt`. The caller has already validated
   * the text (only allowed URLs, short, the rest redacted); this method is the transport and keeps the text out of
   * every store:
   *  - the id goes to the ephemeral ledger BEFORE the driver, so the echo is dropped before any write;
   *  - nothing is upserted into `messages` (unlike `sendSelfText`);
   *  - the engine sends it with no link preview (it would open the link) and its in-RAM copy is wiped;
   *  - the audit line carries the length only.
   * Fixed destination (the own chat), dry-run honored, own limiter.
   */
  async sendSelfEphemeralText(input: {
    text: string;
    messageId: string;
    sessionId: string | null;
    expiresAt: number;
  }): Promise<{ id: string; timestamp: number; outcome: "sent" | "dry_run" }> {
    const ledger = this.ephemeralLedger;
    if (!ledger) throw new WaError("UNSUPPORTED", t("misc.waService.ephemeralUnavailable"));
    const text = sanitizeOutboundText(input.text);
    if (text.trim() === "") throw new WaError("INVALID_INPUT", t("misc.waService.textEmpty"));
    if (text.length > MAX_SELF_TEXT_CHARS)
      throw new WaError("INVALID_INPUT", t("misc.waService.textTooLong", { max: MAX_SELF_TEXT_CHARS }));
    if (!isSafeMessageId(input.messageId))
      throw new WaError("INVALID_INPUT", t("misc.waService.messageIdUnsafe"));
    const selfJid = this.accountJid;
    if (selfJid === null) {
      throw new WaError("NOT_CONNECTED", t("misc.waService.ownAccountNotConnected"));
    }
    const detail = `textLength=${text.length}`;
    const audit = this.selfChatAudit("assistant_secret_link", selfJid);
    try {
      this.requireConnected();
      this.selfSendLimiter?.check();
    } catch (error) {
      const denied = error instanceof WaError && error.code === "RATE_LIMITED";
      audit(denied ? "denied" : "error", `code=${error instanceof WaError ? error.code : "INTERNAL"}`);
      throw error;
    }
    if (this.policy.isDryRun()) {
      audit("dry_run", detail);
      return { id: input.messageId, timestamp: this.now(), outcome: "dry_run" };
    }
    const pendingId = this.selfChatPendingAudit("assistant_secret_link", selfJid, detail);
    try {
      this.runSelfChatHooks({ messageId: input.messageId, chatJid: selfJid, purpose: "notice" });
      ledger.recordEphemeralSecret({
        chatJid: selfJid,
        messageId: input.messageId,
        sessionId: input.sessionId,
        createdAt: this.now(),
        expiresAt: input.expiresAt,
      });
      const sent = await this.callDriver(() =>
        this.driver.sendText(selfJid, text, { messageId: input.messageId, noLinkPreview: true }),
      );
      this.scrubEphemeralRaw(selfJid, sent.id);
      audit("ok", detail, pendingId);
      return { id: sent.id, timestamp: sent.timestamp, outcome: "sent" };
    } catch (error) {
      audit("error", `code=${error instanceof WaError ? error.code : "INTERNAL"} ${detail}`, pendingId);
      throw error;
    }
  }

  /**
   * Voice note to the own chat, sibling of `sendSelfText`. Fixed destination (the account itself), no policy mode
   * or allowlist, but with dry-run, the assistant's own limiter and the `assistant_voice_reply` audit with counts
   * only (size, seconds, whether it quotes), never text or path. Only accepts an `.ogg` (OGG/Opus) inside the TTS
   * temporary folder (`paths.ttsTmpDir`, default `<stateDir>/tts-tmp`), with `realpath` against symlinks.
   * Order: validation, `pending` audit, outbound ledger with the pre-assigned id and the purpose (default
   * `voice_reply`), driver (the ledger always BEFORE the driver: the echo never becomes a request or gets transcribed).
   */
  async sendSelfVoice(
    input: SelfVoiceInput,
  ): Promise<{ id: string; timestamp: number; outcome?: "sent" | "dry_run" }> {
    const messageId = input.messageId ?? this.messageIdFactory();
    if (!isSafeMessageId(messageId)) throw new WaError("INVALID_INPUT", t("misc.waService.messageIdUnsafe"));
    if (input.quotedId !== undefined && !isSafeMessageId(input.quotedId))
      throw new WaError("INVALID_INPUT", t("misc.waService.quotedIdUnsafe"));
    if (
      input.seconds !== undefined &&
      !(Number.isFinite(input.seconds) && input.seconds > 0 && input.seconds <= MAX_SELF_VOICE_SECONDS)
    ) {
      throw new WaError("INVALID_INPUT", t("misc.waService.secondsRange", { max: MAX_SELF_VOICE_SECONDS }));
    }
    if (input.waveform !== undefined) {
      const wave = input.waveform;
      if (
        !(wave instanceof Uint8Array) ||
        wave.length === 0 ||
        wave.length > MAX_SELF_VOICE_WAVEFORM_POINTS ||
        wave.some((v) => v > 100)
      ) {
        throw new WaError(
          "INVALID_INPUT",
          t("misc.waService.waveformRange", { max: MAX_SELF_VOICE_WAVEFORM_POINTS }),
        );
      }
    }
    const selfJid = this.accountJid;
    if (selfJid === null) {
      throw new WaError("NOT_CONNECTED", t("misc.waService.ownAccountNotConnected"));
    }
    const audit = this.selfChatAudit("assistant_voice_reply", selfJid);
    let media: ValidatedVoiceNote;
    try {
      media = await validateVoiceNotePath(input.path, {
        root: this.paths.ttsTmpDir ?? join(this.paths.stateDir, TTS_TMP_DIRNAME),
        maxBytes: MAX_SELF_VOICE_BYTES,
      });
      if (input.quotedId !== undefined) this.checkReplyTarget(selfJid, input.quotedId);
    } catch (error) {
      audit("error", `code=${error instanceof WaError ? error.code : "INTERNAL"}`);
      throw error;
    }
    const seconds = input.seconds === undefined ? null : Math.max(1, Math.round(input.seconds));
    const detail = `sizeBytes=${media.sizeBytes} seconds=${seconds ?? "unknown"} waveform=${input.waveform !== undefined} quoted=${input.quotedId !== undefined}`;
    try {
      this.requireConnected();
      this.selfSendLimiter?.check();
    } catch (error) {
      const denied = error instanceof WaError && error.code === "RATE_LIMITED";
      audit(denied ? "denied" : "error", `code=${error instanceof WaError ? error.code : "INTERNAL"}`);
      throw error;
    }
    if (this.policy.isDryRun()) {
      audit("dry_run", detail);
      return { id: messageId, timestamp: this.now(), outcome: "dry_run" };
    }
    const pendingId = this.selfChatPendingAudit("assistant_voice_reply", selfJid, detail);
    try {
      this.runSelfChatHooks({ messageId, chatJid: selfJid, purpose: input.purpose ?? "voice_reply" });
      const sent = await this.callDriver(() =>
        this.driver.sendMedia(
          selfJid,
          {
            kind: "voice",
            path: media.realPath,
            fileName: media.fileName,
            mimetype: VOICE_NOTE_MIME,
            ...(input.seconds !== undefined ? { seconds: input.seconds } : {}),
            ...(input.waveform !== undefined ? { waveform: input.waveform } : {}),
          },
          { messageId, ...(input.quotedId !== undefined ? { quotedId: input.quotedId } : {}) },
        ),
      );
      if (!this.store.getMessage(selfJid, sent.id)) {
        this.store.upsertMessages([
          {
            ...emptyMessage({
              id: sent.id,
              chatJid: selfJid,
              senderJid: this.accountJid,
              senderName: this.accountName,
              timestamp: sent.timestamp,
              kind: "voice",
            }),
            quotedMessageId: input.quotedId ?? null,
            // The file is temporary (deleted after the send): no local path is stored.
            media: {
              mimetype: VOICE_NOTE_MIME,
              fileName: media.fileName,
              sizeBytes: media.sizeBytes,
              durationSeconds: seconds,
              localPath: null,
            },
          },
        ]);
      }
      audit("ok", detail, pendingId);
      return { id: sent.id, timestamp: sent.timestamp, outcome: "sent" };
    } catch (error) {
      audit("error", `code=${error instanceof WaError ? error.code : "INTERNAL"} ${detail}`, pendingId);
      throw error;
    }
  }

  /**
   * Image or document to the own chat (attachment of `wa notify`). Fixed destination (the account itself), no mode
   * or allowlist, with dry-run, the assistant's limiter and the `assistant_media_reply` audit with type and size only
   * (never caption, name or path). Only accepts a regular file inside `<stateDir>/outbox` (`realpath` rejects links
   * and `..`), up to `policy.maxMediaBytes`. The outbound ledger records the id BEFORE the driver, with purpose `notice`.
   */
  async sendSelfMedia(
    input: SelfMediaInput,
  ): Promise<{ id: string; timestamp: number; outcome?: "sent" | "dry_run" }> {
    const messageId = input.messageId ?? this.messageIdFactory();
    if (!isSafeMessageId(messageId)) throw new WaError("INVALID_INPUT", t("misc.waService.messageIdUnsafe"));
    const selfJid = this.accountJid;
    if (selfJid === null) {
      throw new WaError("NOT_CONNECTED", t("misc.waService.ownAccountNotConnected"));
    }
    const audit = this.selfChatAudit("assistant_media_reply", selfJid);
    const caption =
      input.caption === undefined ? undefined : sanitizeOutboundText(input.caption).trim() || undefined;
    let media: ValidatedMedia;
    try {
      media = await validateMediaPath(input.path, {
        roots: [join(this.paths.stateDir, "outbox")],
        maxBytes: this.policy.config.maxMediaBytes,
        stateDir: this.paths.stateDir,
      });
    } catch (error) {
      audit("error", `code=${error instanceof WaError ? error.code : "INTERNAL"}`);
      throw error;
    }
    const detail = `kind=${input.kind} sizeBytes=${media.sizeBytes}`;
    try {
      this.requireConnected();
      this.selfSendLimiter?.check();
    } catch (error) {
      const denied = error instanceof WaError && error.code === "RATE_LIMITED";
      audit(denied ? "denied" : "error", `code=${error instanceof WaError ? error.code : "INTERNAL"}`);
      throw error;
    }
    if (this.policy.isDryRun()) {
      audit("dry_run", detail);
      return { id: messageId, timestamp: this.now(), outcome: "dry_run" };
    }
    const fileName = input.fileName ?? media.fileName;
    const mimetype = input.mimetype ?? media.mimetype;
    const pendingId = this.selfChatPendingAudit("assistant_media_reply", selfJid, detail);
    try {
      this.runSelfChatHooks({ messageId, chatJid: selfJid, purpose: input.purpose ?? "notice" });
      const sent = await this.callDriver(() =>
        this.driver.sendMedia(
          selfJid,
          {
            kind: input.kind,
            path: media.realPath,
            fileName,
            ...(mimetype !== undefined ? { mimetype } : {}),
            ...(caption !== undefined ? { caption } : {}),
          },
          { messageId },
        ),
      );
      if (!this.store.getMessage(selfJid, sent.id)) {
        this.store.upsertMessages([
          {
            ...emptyMessage({
              id: sent.id,
              chatJid: selfJid,
              senderJid: this.accountJid,
              senderName: this.accountName,
              timestamp: sent.timestamp,
              kind: input.kind,
            }),
            text: caption ?? null,
            // The file is temporary (deleted after the send): no local path is stored.
            media: {
              mimetype: mimetype ?? null,
              fileName,
              sizeBytes: media.sizeBytes,
              durationSeconds: null,
              localPath: null,
            },
          },
        ]);
      }
      audit("ok", detail, pendingId);
      return { id: sent.id, timestamp: sent.timestamp, outcome: "sent" };
    } catch (error) {
      audit("error", `code=${error instanceof WaError ? error.code : "INTERNAL"} ${detail}`, pendingId);
      throw error;
    }
  }

  /**
   * The exact media of a group send, shown to the owner in their own chat right before the card. Fixed destination
   * (the account itself), no mode or allowlist, with dry-run, the assistant's limiter and the `group_card_preview`
   * audit with the type only. File: only the private copy (`<stateDir>/group-media`, checked with `realpath`).
   * Forward: only a stored message, forwarded as is. The outbound ledger records the id BEFORE the driver, with
   * purpose `notice`: the echo never becomes a request from the owner.
   */
  async sendSelfGroupPreview(input: {
    preview: GroupSendPreview;
    messageId: string;
  }): Promise<{ id: string; timestamp: number; outcome?: "sent" | "dry_run" }> {
    if (!isSafeMessageId(input.messageId))
      throw new WaError("INVALID_INPUT", t("misc.waService.messageIdUnsafe"));
    const selfJid = this.accountJid;
    if (selfJid === null) {
      throw new WaError("NOT_CONNECTED", t("misc.waService.ownAccountNotConnected"));
    }
    const preview = input.preview;
    const audit = this.selfChatAudit("group_card_preview", selfJid);
    let run: () => Promise<DriverSendResult>;
    let kind: MessageKind;
    try {
      if (preview.type === "file") {
        if (!(await isInsideSnapshotDir(preview.path, this.groupMediaDir()))) {
          throw new WaError("INVALID_INPUT", t("misc.waService.previewNotPrivate"));
        }
        kind = preview.kind;
        run = () =>
          this.driver.sendMedia(
            selfJid,
            {
              kind: preview.kind,
              path: preview.path,
              fileName: preview.fileName,
              ...(preview.mimetype !== null ? { mimetype: preview.mimetype } : {}),
            },
            { messageId: input.messageId },
          );
      } else {
        const original = this.requireMessage(preview.chatJid, preview.messageId);
        kind = original.kind;
        run = () => this.driver.forward(selfJid, original, { messageId: input.messageId });
      }
      this.requireConnected();
      this.selfSendLimiter?.check();
    } catch (error) {
      const denied = error instanceof WaError && error.code === "RATE_LIMITED";
      audit(denied ? "denied" : "error", `code=${error instanceof WaError ? error.code : "INTERNAL"}`);
      throw error;
    }
    const detail = `type=${preview.type} kind=${kind}`;
    if (this.policy.isDryRun()) {
      audit("dry_run", detail);
      return { id: input.messageId, timestamp: this.now(), outcome: "dry_run" };
    }
    const pendingId = this.selfChatPendingAudit("group_card_preview", selfJid, detail);
    try {
      this.runSelfChatHooks({ messageId: input.messageId, chatJid: selfJid, purpose: "notice" });
      const sent = await this.callDriver(run);
      audit("ok", detail, pendingId);
      return { id: sent.id, timestamp: sent.timestamp, outcome: "sent" };
    } catch (error) {
      audit("error", `code=${error instanceof WaError ? error.code : "INTERNAL"} ${detail}`, pendingId);
      throw error;
    }
  }

  /** Audit writer for sends to the own chat (actor `assistant`); a write failure only goes to the log. */
  private selfChatAudit(
    action: string,
    selfJid: string,
  ): (outcome: AuditEntry["outcome"], text: string | null, pendingId?: number) => number | undefined {
    return (outcome, text, pendingId) => {
      try {
        if (pendingId !== undefined) {
          this.store.updateAudit(pendingId, { outcome, detail: text });
          return pendingId;
        }
        return this.store.appendAudit({
          at: this.now(),
          action,
          chatJid: selfJid,
          actor: "assistant",
          outcome,
          detail: text,
        });
      } catch (error) {
        this.log.error(
          { err: error instanceof Error ? error.message : String(error), action },
          "audit write failed",
        );
        return undefined;
      }
    };
  }

  /** `pending` row before a send to the own chat; without auditing, the send is not even attempted (fail closed). */
  private selfChatPendingAudit(action: string, selfJid: string, detail: string): number {
    try {
      return this.store.appendAudit({
        at: this.now(),
        action,
        chatJid: selfJid,
        actor: "assistant",
        outcome: "pending",
        detail,
      });
    } catch (error) {
      this.log.error(
        { err: error instanceof Error ? error.message : String(error) },
        "audit pending write failed; self chat send aborted",
      );
      throw new WaError("INTERNAL", t("misc.waService.auditUnavailable"));
    }
  }

  // --- connection ------------------------------------------------------------

  async status(): Promise<ConnectionStatus> {
    return {
      state: this.state,
      accountPhone: this.accountJid ? jidToPhone(this.accountJid) : null,
      accountName: this.accountName,
      loginPending: this.state !== "connected" && (this.qr !== null || this.pairingCode !== null),
      mode: this.policy.config.mode,
      dryRun: this.policy.isDryRun(),
      lastConnectedAt: this.lastConnectedAt,
      lastDisconnectReason: this.lastDisconnectReason,
      messageCount: this.store.messageCount(),
      latestSeq: this.store.latestSeq(),
      version: VERSION,
    };
  }

  async login(input: { phone?: string } = {}): Promise<LoginResult> {
    if (this.isConnected()) {
      return this.loginResult(t("misc.waService.login.alreadyConnected"));
    }
    if (this.state === "logged_out") {
      // Revoked session: delete the rest of the local session so the driver generates a new QR.
      await this.callDriver(() => this.driver.logout());
    }
    if (this.state === "stopped" || this.state === "logged_out") await this.start();
    const ready = await this.changes.waitUntil(
      () => this.state === "connected" || this.qr !== null,
      this.loginWaitMs,
    );
    if (this.isConnected()) return this.loginResult(t("misc.waService.login.connected"));
    if (!ready) {
      return this.loginResult(t("misc.waService.login.noQrYet", { state: this.state }));
    }
    if (input.phone) {
      const code = await this.callDriver(() =>
        this.driver.requestPairingCode(phoneDigits(input.phone ?? "")),
      );
      this.pairingCode = code;
      return this.loginResult(t("misc.waService.login.pairingOnPhone"), true);
    }
    return this.loginResult(t("misc.waService.login.scanQr"), true);
  }

  /** Writes the QR PNG (0600) and a self-reloading page to display it. */
  private async writeQrPng(qr: string): Promise<void> {
    const png = await QRCode.toBuffer(qr, { width: 480, margin: 2 });
    await writeFile(this.paths.qrPngPath, png, { mode: 0o600 });
    await chmod(this.paths.qrPngPath, 0o600);
    const page = `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="2"><title>WhatsApp QR</title><body style="margin:0;display:grid;place-items:center;height:100vh;font-family:sans-serif"><div style="text-align:center"><img src="qr.png?t=${Date.now()}" width="480" height="480"><p>${t("misc.waService.qrPage.steps")}</p></div></body>`;
    const pagePath = this.paths.qrPngPath.replace(/\.png$/, ".html");
    await writeFile(pagePath, page, { mode: 0o600 });
  }

  private async loginResult(message: string, withQr = false): Promise<LoginResult> {
    let qrAscii: string | null = null;
    let qrPngPath: string | null = null;
    if (withQr && this.qr) {
      qrAscii = await QRCode.toString(this.qr, { type: "terminal", small: true });
      await this.writeQrPng(this.qr);
      qrPngPath = this.paths.qrPngPath;
    }
    return {
      state: this.state,
      qr: withQr ? this.qr : null,
      qrAscii,
      qrPngPath,
      pairingCode: this.pairingCode,
      message,
    };
  }

  /**
   * Owner-only action: the `mcp` actor is denied. Deletes the engine's originals (`raw_messages`) and cancels the
   * long-polls; the local history only goes away with `purgeData`.
   */
  async logout(input: { purgeData?: boolean } = {}): Promise<{ ok: true }> {
    const ctx: AuditContext = {
      action: "",
      chatJid: null,
      detail: input.purgeData ? "purgeData=true" : null,
      outcome: "ok",
    };
    return this.mutate("logout", ctx, async () => {
      if (this.isAgentActor()) {
        throw new WaError("POLICY_DENIED", t("misc.waService.logoutHumanOnly"), {
          reason: "human_only_action",
          action: "logout",
        });
      }
      await this.requireHuman("logout", { purgeData: input.purgeData === true });
      await this.callDriver(() => this.driver.logout());
      this.state = "logged_out";
      this.qr = null;
      this.pairingCode = null;
      if (input.purgeData) this.store.purgeAll();
      else this.store.purgeRaw();
      this.changes.cancelAll();
      this.changes.notify();
      return { ok: true } as const;
    });
  }

  // --- apelidos --------------------------------------------------------------

  /** Actions that change where a name points are owner-only: a hijacked agent would redirect messages. */
  private assertOwnerOnly(action: "setAlias" | "removeAlias"): void {
    if (!this.isAgentActor()) return;
    throw new WaError(
      "POLICY_DENIED",
      action === "setAlias"
        ? t("misc.waService.aliasHumanOnly.setAlias")
        : t("misc.waService.aliasHumanOnly.removeAlias"),
      { reason: "human_only_action", action },
    );
  }

  async setAlias(input: { alias: string; chat: string }): Promise<Alias> {
    const ctx: AuditContext = { action: "", chatJid: null, detail: null, outcome: "ok" };
    return this.mutate("setAlias", ctx, async () => {
      this.assertOwnerOnly("setAlias");
      await this.requireHuman("alias.set", { alias: input.alias.trim(), target: input.chat.trim() });
      const alias = input.alias.trim();
      if (alias === "" || isJid(alias) || looksLikePhone(alias)) {
        throw new WaError("INVALID_INPUT", t("misc.waService.aliasInvalidName"));
      }
      const target = input.chat.trim();
      const { jid } = await this.resolver.resolve(target, { aliases: false });
      ctx.chatJid = jid;
      const kind = jidKind(jid);
      const explicitGroup = kind === "group" && isJid(target);
      if (kind === "group" && !explicitGroup) {
        throw new WaError("INVALID_INPUT", t("misc.waService.aliasIsGroup", { target }));
      }
      if (kind !== "user" && kind !== "lid" && kind !== "group") {
        throw new WaError("INVALID_INPUT", t("misc.waService.aliasNotUserOrGroup", { jid }));
      }
      const createdAt = this.now();
      this.store.setAlias(alias, jid, createdAt);
      return { alias, jid, createdAt };
    });
  }

  async removeAlias(input: { alias: string }): Promise<{ ok: true }> {
    const ctx: AuditContext = { action: "", chatJid: null, detail: null, outcome: "ok" };
    return this.mutate("removeAlias", ctx, async () => {
      this.assertOwnerOnly("removeAlias");
      await this.requireHuman("alias.remove", { alias: input.alias.trim() });
      const existing = this.store.resolveAlias(input.alias);
      if (!existing)
        throw new WaError("NOT_FOUND", t("misc.waService.aliasNotFound", { alias: input.alias.trim() }));
      ctx.chatJid = existing.jid;
      this.store.removeAlias(input.alias);
      return { ok: true } as const;
    });
  }

  async listAliases(): Promise<Alias[]> {
    this.policy.assertCanRead();
    return this.store.listAliases();
  }

  // --- leitura ---------------------------------------------------------------

  async listChats(input: ListChatsInput = {}): Promise<Page<Chat>> {
    this.policy.assertCanRead();
    const limit = input.limit ?? 30;
    const position = input.cursor ? decodeCursor(input.cursor, 1) : undefined;
    const rows = this.store.queryChats({
      unreadOnly: input.unreadOnly,
      kind: input.kind === "user" || input.kind === "group" ? input.kind : undefined,
      nameLike: input.query,
      limit: limit + 1,
      beforeLastMessageAt: position ? Number(position[0]) : undefined,
      afterJid: position?.[1],
    });
    const items = rows.slice(0, limit);
    const last = items[items.length - 1];
    const more = rows.length > limit && last?.lastMessageAt != null;
    return {
      items: items.map((c) => this.presentChat(c)),
      nextCursor:
        more && last?.lastMessageAt != null ? encodeCursor([String(last.lastMessageAt), last.jid]) : null,
    };
  }

  async getChat(chat: string): Promise<Chat> {
    this.policy.assertCanRead();
    const { jid, name } = await this.resolver.resolve(chat);
    const found = this.store.getChat(jid);
    if (!found && this.store.getContact(jid)) {
      // Known contact without a synced conversation: return an empty chat so the owner can write to it.
      return this.presentChat({
        jid,
        kind: jidKind(jid),
        name,
        unreadCount: 0,
        lastMessageAt: null,
        lastMessagePreview: null,
        archived: false,
        pinned: false,
        mutedUntil: null,
      });
    }
    if (!found) {
      throw new WaError("NOT_FOUND", t("misc.waService.noLocalChat", { jid }));
    }
    return this.presentChat(found);
  }

  /** The owner's own chat (the account's JID) shows as "You" instead of a phone number or empty name. */
  private presentChat(chat: Chat): Chat {
    return this.accountJid !== null && chat.jid === this.accountJid
      ? { ...chat, name: SELF_CHAT_NAME }
      : chat;
  }

  async listMessages(input: ListMessagesInput): Promise<Page<Message>> {
    this.policy.assertCanRead();
    const { jid } = await this.resolver.resolve(input.chat);
    const limit = input.limit ?? 30;
    const position = input.cursor ? decodeCursor(input.cursor, 2) : undefined;
    const rows = this.store.queryMessages({
      chatJid: jid,
      before: position ? Number(position[0]) : input.before,
      beforeSeq: position ? Number(position[1]) : undefined,
      after: input.after,
      fromMe: input.fromMe,
      kind: input.kind,
      limit: limit + 1,
      order: "desc",
    });
    const items = rows.slice(0, limit);
    const last = items[items.length - 1];
    return {
      items,
      nextCursor:
        rows.length > limit && last ? encodeCursor([String(last.timestamp), String(last.seq)]) : null,
    };
  }

  async getMessageContext(input: MessageTarget & { before?: number; after?: number }): Promise<Message[]> {
    this.policy.assertCanRead();
    const { jid } = await this.resolver.resolve(input.chat);
    this.requireMessage(jid, input.messageId);
    return this.store.messageContext(jid, input.messageId, input.before ?? 5, input.after ?? 5);
  }

  async searchMessages(input: SearchMessagesInput): Promise<Message[]> {
    this.policy.assertCanRead();
    const jid = input.chat ? (await this.resolver.resolve(input.chat)).jid : undefined;
    try {
      return this.store.searchMessages(input.query, jid, input.limit ?? 20);
    } catch (error) {
      if (error instanceof WaError) throw error;
      throw new WaError("INVALID_INPUT", t("misc.waService.searchParseFailed"));
    }
  }

  async searchContacts(input: { query: string; limit?: number }): Promise<Contact[]> {
    this.policy.assertCanRead();
    return this.store.searchContacts(input.query, input.limit ?? 20);
  }

  async getContact(chat: string): Promise<Contact> {
    this.policy.assertCanRead();
    const { jid, name } = await this.resolver.resolve(chat);
    const found = this.store.getContact(jid);
    if (found) return found;
    if (jidKind(jid) !== "user") throw new WaError("NOT_FOUND", t("misc.waService.noContactKnown", { jid }));
    return { jid, phone: jidToPhone(jid), name, pushName: null, isBusiness: false };
  }

  async listGroups(input: { query?: string; limit?: number } = {}): Promise<GroupInfo[]> {
    this.policy.assertCanRead();
    return this.store.listGroups(input.query, input.limit ?? 50);
  }

  async getGroupInfo(chat: string): Promise<GroupInfo> {
    this.policy.assertCanRead();
    const { jid } = await this.resolveGroup(chat);
    const local = this.store.getGroup(jid);
    if (local) return local;
    this.requireConnected();
    const fresh = await this.callDriver(() => this.driver.groupFetch(jid));
    this.store.upsertGroups([fresh]);
    return fresh;
  }

  async getNewMessages(input: NewMessagesInput = {}): Promise<NewMessagesResult> {
    this.policy.assertCanRead();
    const jid = input.chat ? (await this.resolver.resolve(input.chat)).jid : undefined;
    const hidden = this.hiddenSelfChat();
    if (input.sinceSeq === undefined)
      return withSelfChatNotice({ items: [], cursor: this.store.latestSeq() }, hidden, jid);
    if (hidden !== null && jid === hidden)
      return withSelfChatNotice(this.skipTo(input.sinceSeq), hidden, jid);
    return withSelfChatNotice(
      this.collectNew(input.sinceSeq, jid, input.includeFromMe ?? false, input.limit ?? 50, hidden),
      hidden,
      jid,
    );
  }

  async waitForMessages(
    input: WaitForMessagesInput,
    opts: { signal?: AbortSignal } = {},
  ): Promise<NewMessagesResult> {
    this.policy.assertCanRead();
    const jid = input.chat ? (await this.resolver.resolve(input.chat)).jid : undefined;
    const timeoutMs = Math.min(Math.max(input.timeoutMs ?? DEFAULT_WAIT_MS, 0), MAX_WAIT_MS);
    const includeFromMe = input.includeFromMe ?? false;
    const limit = input.limit ?? 50;
    const hidden = this.hiddenSelfChat();
    let latest: NewMessagesResult = { items: [], cursor: input.sinceSeq ?? this.store.latestSeq() };
    const since = latest.cursor;
    // Listening only to the own chat while the assistant routes it: there is nothing to wait for; answer right away with the notice.
    if (hidden !== null && jid === hidden) return withSelfChatNotice(this.skipTo(since), hidden, jid);
    await this.changes.waitUntil(
      () => {
        latest = this.collectNew(latest.cursor, jid, includeFromMe, limit, hidden);
        return latest.items.length > 0;
      },
      timeoutMs,
      opts.signal,
    );
    const result =
      since === latest.cursor && latest.items.length === 0 ? { items: [], cursor: since } : latest;
    return withSelfChatNotice(result, hidden, jid);
  }

  /** Cursor at the end of the store, with no items (the requested chat is hidden in this call). */
  private skipTo(since: number): NewMessagesResult {
    return { items: [], cursor: Math.max(since, this.store.latestSeq()) };
  }

  /**
   * Messages with `seq > since`, without history batches (durable filter in the store). If the query exhausted
   * the eligible messages, the cursor advances to the latest `seq` (nothing eligible is lost: the store is
   * synchronous) and later queries do not rescan history/own messages already discarded.
   */
  private collectNew(
    since: number,
    chatJid: string | undefined,
    includeFromMe: boolean,
    limit: number,
    hiddenChatJid: string | null = null,
  ): NewMessagesResult {
    const items = this.store.queryMessages({
      chatJid,
      sinceSeq: since,
      excludeHistory: true,
      fromMe: includeFromMe ? undefined : false,
      limit,
      order: "asc",
    });
    const exhausted = items.length < limit;
    const last = items[items.length - 1];
    const cursor = exhausted ? Math.max(since, this.store.latestSeq()) : (last?.seq ?? since);
    // The cursor advances over what was read (including the hidden chat), so the own chat is not re-read on the next call.
    const visible = hiddenChatJid === null ? items : items.filter((m) => m.chatJid !== hiddenChatJid);
    return { items: visible, cursor };
  }

  async downloadMedia(input: MessageTarget): Promise<DownloadMediaResult> {
    this.policy.assertCanRead();
    const { jid } = await this.resolver.resolve(input.chat);
    const message = this.requireMessage(jid, input.messageId);
    if (!message.media)
      throw new WaError(
        "INVALID_INPUT",
        t("misc.waService.messageNoMedia", { id: input.messageId, kind: message.kind }),
      );
    const limit = this.policy.config.maxMediaBytes;
    if (message.media.sizeBytes !== null && message.media.sizeBytes > limit) {
      throw new WaError(
        "INVALID_INPUT",
        t("misc.waService.mediaTooLarge", { bytes: message.media.sizeBytes, limit }),
      );
    }
    if (message.media.localPath) {
      const info = await stat(message.media.localPath).catch(() => null);
      if (info?.isFile()) {
        return { path: message.media.localPath, mimetype: message.media.mimetype, sizeBytes: info.size };
      }
    }
    this.requireConnected();
    const downloaded = await this.callDriver(() =>
      this.driver.downloadMedia(message, this.paths.mediaDir, {
        maxBytes: limit,
        timeoutMs: MEDIA_DOWNLOAD_TIMEOUT_MS,
      }),
    ).catch((error: unknown) => {
      if (error instanceof WaError && error.code === "NOT_FOUND") {
        throw new WaError("NOT_FOUND", t("misc.waService.mediaNotDownloadable", { id: message.id }), {
          chatJid: jid,
          messageId: message.id,
        });
      }
      throw error;
    });
    this.store.setMediaPath(jid, message.id, downloaded.path);
    return downloaded;
  }

  async checkNumbers(phones: string[]): Promise<{ phone: string; exists: boolean; jid: string | null }[]> {
    this.policy.assertCanRead();
    this.requireConnected();
    const digits = phones.map(phoneDigits);
    return this.callDriver(() => this.driver.onWhatsApp(digits));
  }

  // --- low-risk actions (interact) -------------------------------------------

  async markRead(input: { chat: string; messageIds?: string[] }): Promise<{ ok: true }> {
    return this.interact(
      "mark_read",
      input.chat,
      false,
      async (jid) => {
        const messages = input.messageIds
          ? input.messageIds.map((id) => this.requireMessage(jid, id))
          : this.store.queryMessages({ chatJid: jid, fromMe: false, limit: 50, order: "desc" });
        await this.callDriver(() => this.driver.markRead(jid, messages));
        this.store.upsertChats([{ jid, unreadCount: 0 }]);
      },
      true,
    );
  }

  async react(input: MessageTarget & { emoji: string }): Promise<{ ok: true }> {
    return this.interact(
      "react",
      input.chat,
      true,
      async (jid) => {
        const message = this.requireMessage(jid, input.messageId);
        await this.callDriver(() => this.driver.react(jid, message, input.emoji));
      },
      true,
      (jid) => {
        const message = this.requireMessage(jid, input.messageId);
        return reactBody(input.emoji, message.kind, message.text);
      },
    );
  }

  async star(input: MessageTarget & { starred: boolean }): Promise<{ ok: true }> {
    return this.interact("star", input.chat, false, async (jid) => {
      const message = this.requireMessage(jid, input.messageId);
      await this.callDriver(() => this.driver.star(jid, message, input.starred));
      this.store.patchMessage(jid, message.id, { starred: input.starred });
    });
  }

  async pinChat(input: { chat: string; pinned: boolean }): Promise<{ ok: true }> {
    return this.interact("pin_chat", input.chat, false, async (jid) => {
      await this.callDriver(() => this.driver.pinChat(jid, input.pinned));
      this.store.upsertChats([{ jid, pinned: input.pinned }]);
    });
  }

  async muteChat(input: { chat: string; durationMs: number | null }): Promise<{ ok: true }> {
    return this.interact("mute_chat", input.chat, false, async (jid) => {
      const until = input.durationMs === null ? null : this.now() + input.durationMs;
      await this.callDriver(() => this.driver.muteChat(jid, until));
      this.store.upsertChats([{ jid, mutedUntil: until }]);
    });
  }

  async archiveChat(input: { chat: string; archived: boolean }): Promise<{ ok: true }> {
    return this.interact("archive_chat", input.chat, false, async (jid) => {
      const last = this.store.queryMessages({ chatJid: jid, limit: 5, order: "desc" });
      await this.callDriver(() => this.driver.archiveChat(jid, input.archived, last));
      this.store.upsertChats([{ jid, archived: input.archived }]);
    });
  }

  async setTyping(input: {
    chat: string;
    state: "composing" | "recording" | "paused";
  }): Promise<{ ok: true }> {
    return this.interact(
      "set_typing",
      input.chat,
      true,
      async (jid) => {
        await this.callDriver(() => this.driver.setTyping(jid, input.state));
      },
      true,
    );
  }

  /**
   * Low-risk action: requires `interact` mode. `visible=true` (reaction, presence) is visible to third parties
   * and therefore also goes through the allowlist. `limited=true` (react, type, mark read) consumes the
   * `interactionsPerMinute` limit. Marking as read skips the allowlist, but sends a read receipt.
   */
  private async interact(
    action: string,
    chat: string,
    visible: boolean,
    run: (jid: string) => Promise<void>,
    limited = false,
    groupCard?: (jid: string) => string,
  ): Promise<{ ok: true }> {
    const ctx: AuditContext = { action: "", chatJid: null, detail: null, outcome: "ok" };
    return this.mutate(action, ctx, async () => {
      this.policy.assertMode("interact", action);
      const resolved = await this.resolver.resolve(chat);
      const { jid } = resolved;
      ctx.chatJid = jid;
      // Only the reaction gets a card (it is content visible in the group); presence in a group follows the allowlist.
      const card = groupCard !== undefined && this.needsGroupCard(jid);
      if (visible) this.policy.assertRecipientAllowed(jid, jidKind(jid), { ownerConfirmsEach: card });
      const body = card && groupCard ? groupCard(jid) : null;
      if (this.policy.isDryRun()) {
        ctx.outcome = "dry_run";
        return { ok: true } as const;
      }
      this.requireConnected();
      if (card && body !== null) {
        await this.confirmGroupSend({
          jid,
          name: resolved.name,
          action: action as GroupSendAction,
          body,
          payload: { action, chat: jid },
        });
        this.recheckRecipient(jid, true);
      }
      if (limited) this.policy.acquireInteractionSlot();
      await run(jid);
      return { ok: true } as const;
    });
  }

  // --- envio -----------------------------------------------------------------

  sendText(input: SendTextInput): Promise<SendResult> {
    return this.sendDirect({ type: "text", input });
  }
  sendMedia(input: SendMediaInput): Promise<SendResult> {
    return this.sendDirect({ type: "media", input });
  }
  sendLocation(input: SendLocationInput): Promise<SendResult> {
    return this.sendDirect({ type: "location", input });
  }
  sendContact(input: SendContactInput): Promise<SendResult> {
    return this.sendDirect({ type: "contact", input });
  }
  sendPoll(input: SendPollInput): Promise<SendResult> {
    return this.sendDirect({ type: "poll", input });
  }

  private sendDirect(draftInput: DraftInput): Promise<SendResult> {
    const ctx: AuditContext = { action: "", chatJid: null, detail: null, outcome: "ok" };
    return this.mutate(`send_${draftInput.type}`, ctx, async () => {
      const action = `send_${draftInput.type}`;
      this.policy.assertCanSendDirect(action);
      const prepared = await this.prepare(draftInput, true);
      try {
        ctx.chatJid = prepared.jid;
        ctx.detail = prepared.detail;
        return await this.deliver(prepared, ctx, () => this.policy.assertCanSendDirect(action));
      } finally {
        await prepared.cleanup?.();
      }
    });
  }

  /** Allowlist, dry-run, connection, rate/jitter, send and local persistence of the sent message. */
  private async deliver(
    prepared: PreparedSend,
    ctx: AuditContext,
    modeGate: () => void,
  ): Promise<SendResult> {
    // Group with conditional release: the owner confirms this send, with the group and the exact content.
    const card = this.needsGroupCard(prepared.jid);
    this.policy.assertRecipientAllowed(prepared.jid, jidKind(prepared.jid), { ownerConfirmsEach: card });
    const body = card ? prepared.cardBody() : null;
    if (this.policy.isDryRun()) {
      ctx.outcome = "dry_run";
      return { outcome: "dry_run", messageId: null, chatJid: prepared.jid, timestamp: this.now() };
    }
    this.requireConnected();
    if (body !== null) {
      await this.confirmGroupSend({
        jid: prepared.jid,
        name: prepared.chatName,
        action: groupActionOf(ctx.action, prepared.kind),
        body,
        payload: prepared.cardPayload ?? prepared.draftInput,
        preview: prepared.cardPreview ?? null,
      });
    }
    await this.holdSlot(ctx, prepared.jid, () => {
      modeGate();
      this.recheckRecipient(prepared.jid, card);
    });
    // A send that lands in the own chat: the id is chosen here and the ledger records it BEFORE the driver call,
    // so the echo (which can arrive before `sendText` returns) is recognized as the daemon's own output.
    let presetId: string | undefined;
    if (this.isSelfChat(prepared.jid) || this.ledgerChats.has(prepared.jid.toLowerCase())) {
      presetId = this.messageIdFactory();
      this.runSelfChatHooks({
        messageId: presetId,
        chatJid: prepared.jid,
        purpose: this.ledgerPurposeForActor(),
      });
    }
    const sent = await this.callDriver(() => prepared.execute(presetId));
    const message = prepared.toMessage(sent);
    if (!this.store.getMessage(message.chatJid, message.id)) this.store.upsertMessages([message]);
    return { outcome: "sent", messageId: sent.id, chatJid: prepared.jid, timestamp: sent.timestamp };
  }

  async forwardMessage(input: MessageTarget & { toChat: string }): Promise<SendResult> {
    const ctx: AuditContext = { action: "", chatJid: null, detail: null, outcome: "ok" };
    return this.mutate("send_forward", ctx, async () => {
      this.policy.assertCanSendDirect("send_forward");
      const source = await this.resolver.resolve(input.chat);
      const message = this.requireMessage(source.jid, input.messageId);
      const target = await this.resolver.resolve(input.toChat);
      ctx.chatJid = target.jid;
      ctx.detail = `kind=${message.kind}`;
      // Forwarded media goes to the owner's chat first, forwarded as is.
      const mediaPreview = message.kind !== "text";
      return this.deliver(
        {
          draftInput: { type: "text", input: { chat: target.jid, text: "" } },
          jid: target.jid,
          kind: "text",
          detail: ctx.detail,
          preview: "",
          chatName: target.name,
          cardBody: () =>
            forwardBody({
              kind: message.kind,
              text: message.text,
              source: this.chatLabel(source),
              author: message.fromMe ? "you" : this.personLabel(message.senderJid ?? source.jid),
              mediaPreview,
            }),
          cardPayload: { forwardFrom: source.jid, messageId: message.id, toChat: target.jid },
          ...(mediaPreview
            ? { cardPreview: { type: "forward" as const, chatJid: source.jid, messageId: message.id } }
            : {}),
          execute: (messageId) => this.driver.forward(target.jid, message, idOpts(messageId)),
          toMessage: (sent) => ({
            ...message,
            id: sent.id,
            chatJid: target.jid,
            senderJid: this.accountJid,
            senderName: this.accountName,
            fromMe: true,
            timestamp: sent.timestamp,
            forwarded: true,
            starred: false,
            edited: false,
            deleted: false,
            reactions: {},
          }),
        },
        ctx,
        () => this.policy.assertCanSendDirect("send_forward"),
      );
    });
  }

  async editMessage(input: MessageTarget & { text: string }): Promise<{ ok: true }> {
    return this.ownMessageAction(
      "send_edit",
      input,
      async (jid, message) => {
        if (input.text.trim() === "") throw new WaError("INVALID_INPUT", t("misc.waService.textEmpty"));
        await this.callDriver(() => this.driver.edit(jid, message.id, input.text));
        this.store.patchMessage(jid, message.id, { text: input.text, edited: true });
      },
      `textLength=${input.text.length}`,
      false,
      (message) => editBody(message.text, input.text),
      { text: input.text },
    );
  }

  async deleteMessage(input: MessageTarget & { forEveryone: boolean }): Promise<{ ok: true }> {
    return this.ownMessageAction(
      "send_delete",
      input,
      async (jid, message) => {
        await this.callDriver(() => this.driver.deleteMessage(jid, message, input.forEveryone));
        if (input.forEveryone) this.store.patchMessage(jid, message.id, { deleted: true });
      },
      `forEveryone=${input.forEveryone}`,
      !input.forEveryone,
      // Deleting only for me does not change the group: no card (and the usual allowlist applies).
      input.forEveryone ? (message) => deleteBody(message.kind, message.text) : undefined,
      { forEveryone: input.forEveryone },
    );
  }

  /** Edit/removal: `send` mode, allowlist, rate and dry-run. Editing requires an own message. */
  private async ownMessageAction(
    action: string,
    input: MessageTarget,
    run: (jid: string, message: Message) => Promise<void>,
    detail: string,
    anyMessage = false,
    groupCard?: (message: Message) => string,
    cardPayload?: Record<string, unknown>,
  ): Promise<{ ok: true }> {
    const ctx: AuditContext = { action: "", chatJid: null, detail, outcome: "ok" };
    return this.mutate(action, ctx, async () => {
      this.policy.assertCanSendDirect(action);
      const resolved = await this.resolver.resolve(input.chat);
      const { jid } = resolved;
      ctx.chatJid = jid;
      const message = this.requireMessage(jid, input.messageId);
      if (!message.fromMe && !anyMessage) {
        throw new WaError("INVALID_INPUT", t("misc.waService.notOwnMessage", { id: input.messageId }));
      }
      const card = groupCard !== undefined && this.needsGroupCard(jid);
      this.policy.assertRecipientAllowed(jid, jidKind(jid), { ownerConfirmsEach: card });
      const body = card && groupCard ? groupCard(message) : null;
      if (this.policy.isDryRun()) {
        ctx.outcome = "dry_run";
        return { ok: true } as const;
      }
      this.requireConnected();
      if (body !== null) {
        await this.confirmGroupSend({
          jid,
          name: resolved.name,
          action: action as GroupSendAction,
          body,
          payload: { messageId: message.id, ...(cardPayload ?? {}) },
        });
      }
      await this.holdSlot(ctx, jid, () => {
        this.policy.assertCanSendDirect(action);
        this.recheckRecipient(jid, card);
      });
      await run(jid, message);
      return { ok: true } as const;
    });
  }

  // --- preparing and validating sends ----------------------------------------

  /** `forSend`: the preparation is for a send right now (group media is copied to the private folder; a draft does not copy). */
  private async prepare(draftInput: DraftInput, forSend = false): Promise<PreparedSend> {
    switch (draftInput.type) {
      case "text":
        return this.prepareText(draftInput.input);
      case "media":
        return this.prepareMedia(draftInput.input, forSend);
      case "location":
        return this.prepareLocation(draftInput.input);
      case "contact":
        return this.prepareContact(draftInput.input);
      case "poll":
        return this.preparePoll(draftInput.input);
    }
  }

  private display(chat: ResolvedChat): string {
    return chat.name ? `${chat.name} <${chat.jid}>` : chat.jid;
  }

  private checkReplyTarget(jid: string, replyToMessageId: string | undefined): void {
    if (replyToMessageId && !this.store.getMessage(jid, replyToMessageId)) {
      throw new WaError(
        "NOT_FOUND",
        t("misc.waService.replyTargetNotFound", { id: replyToMessageId, chat: jid }),
      );
    }
  }

  private async prepareText(input: SendTextInput): Promise<PreparedSend> {
    if (input.text.trim() === "") throw new WaError("INVALID_INPUT", t("misc.waService.textEmptyProvide"));
    const chat = await this.resolver.resolve(input.chat);
    this.checkReplyTarget(chat.jid, input.replyToMessageId);
    for (const mention of input.mentions ?? []) {
      if (!isJid(mention)) throw new WaError("INVALID_INPUT", t("misc.waService.mentionNotJid", { mention }));
    }
    const normalized: SendTextInput = { ...input, chat: chat.jid };
    return {
      draftInput: { type: "text", input: normalized },
      jid: chat.jid,
      kind: "text",
      detail: `textLength=${input.text.length} reply=${input.replyToMessageId !== undefined} mentions=${input.mentions?.length ?? 0}`,
      preview: t("misc.waService.preview.text", {
        chat: this.display(chat),
        text: truncate(input.text, PREVIEW_LENGTH),
      }),
      chatName: chat.name,
      cardBody: () =>
        textBody(input.text, {
          reply: this.replyContext(chat.jid, input.replyToMessageId),
          mentions: (input.mentions ?? []).map((m) => this.personLabel(m)),
        }),
      execute: (messageId) =>
        this.driver.sendText(chat.jid, input.text, {
          quotedId: input.replyToMessageId,
          mentions: input.mentions,
          ...(messageId ? { messageId } : {}),
        }),
      toMessage: (sent) => ({
        ...emptyMessage({
          id: sent.id,
          chatJid: chat.jid,
          senderJid: this.accountJid,
          senderName: this.accountName,
          timestamp: sent.timestamp,
          kind: "text",
        }),
        text: input.text,
        quotedMessageId: input.replyToMessageId ?? null,
      }),
    };
  }

  private async prepareMedia(input: SendMediaInput, forSend: boolean): Promise<PreparedSend> {
    const chat = await this.resolver.resolve(input.chat);
    this.checkReplyTarget(chat.jid, input.replyToMessageId);
    const media = await validateMediaPath(input.path, {
      roots: this.policy.config.mediaRoots,
      maxBytes: this.policy.config.maxMediaBytes,
      stateDir: this.paths.stateDir,
    });
    if (input.kind === "voice" && !/^audio\/ogg/.test(media.mimetype ?? "")) {
      throw new WaError("INVALID_INPUT", t("misc.waService.voiceNotOgg"));
    }
    const fileName = input.fileName ?? media.fileName;
    const normalized: SendMediaInput = { ...input, chat: chat.jid, path: media.realPath };
    const kind: MessageKind = input.kind;
    // Group media with a card is sent from the private copy, whose bytes the owner approves.
    let snapshot: MediaSnapshot | null = null;
    if (forSend && this.needsGroupCard(chat.jid)) {
      snapshot = await snapshotMedia(media.realPath, {
        dir: this.groupMediaDir(),
        maxBytes: this.policy.config.maxMediaBytes,
      });
    }
    const frozen = snapshot;
    const sendPath = frozen?.path ?? media.realPath;
    const sizeBytes = frozen?.sizeBytes ?? media.sizeBytes;
    return {
      draftInput: { type: "media", input: normalized },
      jid: chat.jid,
      kind: "media",
      detail: `mediaKind=${input.kind} sizeBytes=${media.sizeBytes} caption=${input.caption !== undefined}`,
      preview: input.caption
        ? t("misc.waService.preview.mediaCaption", {
            kind: input.kind,
            file: fileName,
            size: media.sizeBytes,
            chat: this.display(chat),
            caption: truncate(input.caption, PREVIEW_LENGTH),
          })
        : t("misc.waService.preview.media", {
            kind: input.kind,
            file: fileName,
            size: media.sizeBytes,
            chat: this.display(chat),
          }),
      chatName: chat.name,
      cardBody: () =>
        mediaBody({
          kind: input.kind,
          realName: media.fileName,
          declaredName: input.fileName ?? null,
          sizeBytes,
          sha256: frozen?.sha256 ?? null,
          ...(input.caption !== undefined ? { caption: input.caption } : {}),
          reply: this.replyContext(chat.jid, input.replyToMessageId),
        }),
      ...(frozen
        ? {
            cardPayload: {
              ...normalized,
              path: frozen.path,
              sha256: frozen.sha256,
              sizeBytes: frozen.sizeBytes,
            },
            cardPreview: {
              type: "file" as const,
              path: frozen.path,
              kind: input.kind,
              mimetype: media.mimetype ?? null,
              fileName: media.fileName,
            },
            cleanup: async () => {
              await removeSnapshot(frozen.path);
            },
          }
        : {}),
      execute: (messageId) =>
        this.driver.sendMedia(
          chat.jid,
          {
            kind: input.kind,
            path: sendPath,
            caption: input.caption,
            fileName,
            mimetype: media.mimetype,
          },
          { quotedId: input.replyToMessageId, ...(messageId ? { messageId } : {}) },
        ),
      toMessage: (sent) => ({
        ...emptyMessage({
          id: sent.id,
          chatJid: chat.jid,
          senderJid: this.accountJid,
          senderName: this.accountName,
          timestamp: sent.timestamp,
          kind,
        }),
        text: input.caption ?? null,
        quotedMessageId: input.replyToMessageId ?? null,
        media: {
          mimetype: media.mimetype ?? null,
          fileName,
          sizeBytes,
          durationSeconds: null,
          // The private copy is deleted after the send: no local path is stored for it.
          localPath: frozen ? null : media.realPath,
        },
      }),
    };
  }

  private async prepareLocation(input: SendLocationInput): Promise<PreparedSend> {
    if (!Number.isFinite(input.latitude) || Math.abs(input.latitude) > 90)
      throw new WaError("INVALID_INPUT", t("misc.waService.latitudeRange"));
    if (!Number.isFinite(input.longitude) || Math.abs(input.longitude) > 180)
      throw new WaError("INVALID_INPUT", t("misc.waService.longitudeRange"));
    const chat = await this.resolver.resolve(input.chat);
    return {
      draftInput: { type: "location", input: { ...input, chat: chat.jid } },
      jid: chat.jid,
      kind: "location",
      detail: `hasName=${input.name !== undefined} hasAddress=${input.address !== undefined}`,
      preview: input.name
        ? t("misc.waService.preview.locationNamed", {
            latitude: input.latitude,
            longitude: input.longitude,
            name: input.name,
            chat: this.display(chat),
          })
        : t("misc.waService.preview.location", {
            latitude: input.latitude,
            longitude: input.longitude,
            chat: this.display(chat),
          }),
      chatName: chat.name,
      cardBody: () => locationBody(input),
      execute: (messageId) =>
        this.driver.sendLocation(
          chat.jid,
          {
            latitude: input.latitude,
            longitude: input.longitude,
            name: input.name,
            address: input.address,
          },
          idOpts(messageId),
        ),
      toMessage: (sent) => ({
        ...emptyMessage({
          id: sent.id,
          chatJid: chat.jid,
          senderJid: this.accountJid,
          senderName: this.accountName,
          timestamp: sent.timestamp,
          kind: "location",
        }),
      }),
    };
  }

  private async prepareContact(input: SendContactInput): Promise<PreparedSend> {
    if (input.contacts.length === 0) throw new WaError("INVALID_INPUT", t("misc.waService.contactsEmpty"));
    const contacts = input.contacts.map((c) => {
      const digits = phoneDigits(c.phone);
      if (digits.length < 8 || digits.length > 15)
        throw new WaError("INVALID_INPUT", t("misc.waService.contactPhoneInvalid", { phone: c.phone }));
      return { displayName: c.displayName, phone: digits };
    });
    const chat = await this.resolver.resolve(input.chat);
    return {
      draftInput: { type: "contact", input: { chat: chat.jid, contacts } },
      jid: chat.jid,
      kind: "contact",
      detail: `contacts=${contacts.length}`,
      preview: tn("misc.waService.preview.contact", contacts.length, {
        names: contacts.map((c) => c.displayName).join(", "),
        chat: this.display(chat),
      }),
      chatName: chat.name,
      cardBody: () => contactBody(contacts),
      execute: (messageId) => this.driver.sendContacts(chat.jid, contacts, idOpts(messageId)),
      toMessage: (sent) => ({
        ...emptyMessage({
          id: sent.id,
          chatJid: chat.jid,
          senderJid: this.accountJid,
          senderName: this.accountName,
          timestamp: sent.timestamp,
          kind: "contact",
        }),
      }),
    };
  }

  private async preparePoll(input: SendPollInput): Promise<PreparedSend> {
    const options = input.options.map((o) => o.trim());
    if (options.length < 2 || options.length > 12)
      throw new WaError("INVALID_INPUT", t("misc.waService.pollOptionsCount"));
    if (options.some((o) => o === ""))
      throw new WaError("INVALID_INPUT", t("misc.waService.pollOptionEmpty"));
    if (new Set(options.map((o) => o.toLowerCase())).size !== options.length)
      throw new WaError("INVALID_INPUT", t("misc.waService.pollOptionsUnique"));
    if (input.question.trim() === "") throw new WaError("INVALID_INPUT", t("misc.waService.questionEmpty"));
    const chat = await this.resolver.resolve(input.chat);
    const multipleAnswers = input.multipleAnswers ?? false;
    return {
      draftInput: { type: "poll", input: { ...input, chat: chat.jid, options } },
      jid: chat.jid,
      kind: "poll",
      detail: `options=${options.length} multipleAnswers=${multipleAnswers}`,
      preview: t("misc.waService.preview.poll", {
        question: truncate(input.question, PREVIEW_LENGTH),
        options: options.length,
        chat: this.display(chat),
      }),
      chatName: chat.name,
      cardBody: () => pollBody(input.question, options, multipleAnswers),
      execute: (messageId) =>
        this.driver.sendPoll(
          chat.jid,
          { question: input.question, options, multipleAnswers },
          idOpts(messageId),
        ),
      toMessage: (sent) => ({
        ...emptyMessage({
          id: sent.id,
          chatJid: chat.jid,
          senderJid: this.accountJid,
          senderName: this.accountName,
          timestamp: sent.timestamp,
          kind: "poll",
        }),
        text: input.question,
      }),
    };
  }

  // --- rascunhos -------------------------------------------------------------

  async createDraft(input: DraftInput): Promise<Draft> {
    const ctx: AuditContext = { action: "", chatJid: null, detail: null, outcome: "ok" };
    return this.mutate("draft_create", ctx, async () => {
      this.policy.assertCanDraft("draft_create");
      const prepared = await this.prepare(input);
      ctx.chatJid = prepared.jid;
      ctx.detail = prepared.detail;
      // A draft for a group sends nothing; it is the draft's confirmation that goes through the owner's card.
      const card = this.needsGroupCard(prepared.jid);
      this.policy.assertRecipientAllowed(prepared.jid, jidKind(prepared.jid), { ownerConfirmsEach: card });
      if (card) prepared.cardBody();
      const now = this.now();
      const draft: Draft = {
        id: randomUUID(),
        chatJid: prepared.jid,
        kind: prepared.kind,
        preview: prepared.preview,
        payload: prepared.draftInput,
        createdAt: now,
        expiresAt: now + DRAFT_TTL_MS,
        status: "pending",
      };
      this.store.saveDraft(draft);
      return draft;
    });
  }

  async listDrafts(): Promise<Draft[]> {
    this.policy.assertCanRead();
    this.store.expireDrafts(this.now());
    return this.store.listDrafts();
  }

  async confirmDraft(input: { draftId: string }): Promise<SendResult> {
    const ctx: AuditContext = { action: "", chatJid: null, detail: null, outcome: "ok" };
    return this.mutate("send_draft", ctx, async () => {
      this.policy.assertCanDraft("send_draft");
      if (this.isAgentActor() && !this.policy.config.agentMayConfirmDrafts) {
        throw new WaError("POLICY_DENIED", t("misc.waService.draftHumanOnly"), {
          reason: "human_only_action",
          setting: "policy.agentMayConfirmDrafts",
        });
      }
      // Gate dialog BEFORE reading the draft: everything below (expiry, atomic claim) happens after the owner's
      // decision, on the current state.
      if (this.humanGate && !this.isAgentActor()) {
        const pending = this.store.getDraft(input.draftId);
        await this.requireHuman("draft.confirm", {
          draft: input.draftId,
          ...(pending ? { recipient: pending.chatJid, kind: pending.kind } : {}),
        });
      }
      const now = this.now();
      this.store.expireDrafts(now);
      const draft = this.store.getDraft(input.draftId);
      if (!draft) throw new WaError("NOT_FOUND", t("misc.waService.draftNotFound", { id: input.draftId }));
      ctx.chatJid = draft.chatJid;
      if (draft.status !== "pending") {
        throw new WaError(
          "INVALID_INPUT",
          t("misc.waService.draftNotPending", { id: draft.id, status: draft.status }),
        );
      }
      if (draft.expiresAt <= now) {
        this.store.setDraftStatus(draft.id, "expired");
        throw new WaError("INVALID_INPUT", t("misc.waService.draftExpired", { id: draft.id }));
      }
      // Claim the draft atomically BEFORE any `await`: concurrent confirmations (CLI + agent, or two clicks) race
      // on the same conditional UPDATE and only one wins; the others see a non-pending draft.
      if (!this.store.claimDraft(draft.id)) {
        throw new WaError("INVALID_INPUT", t("misc.waService.draftClaimed", { id: draft.id }));
      }
      let sent = false;
      try {
        // Policy and file are revalidated now: they may have changed since creation.
        const prepared = await this.prepare(draft.payload as DraftInput, true);
        try {
          ctx.detail = `${prepared.detail} via=draft`;
          this.policy.assertRecipientAllowed(prepared.jid, jidKind(prepared.jid), {
            ownerConfirmsEach: this.needsGroupCard(prepared.jid),
          });
          const result = await this.deliver(prepared, ctx, () => this.policy.assertCanDraft("send_draft"));
          sent = result.outcome === "sent";
          return result;
        } finally {
          await prepared.cleanup?.();
        }
      } finally {
        // Failure, denial or dry-run: the draft goes back to pending (only a real send consumes it).
        if (!sent) this.store.setDraftStatus(draft.id, "pending");
      }
    });
  }

  async discardDraft(input: { draftId: string }): Promise<{ ok: true }> {
    this.policy.assertCanRead();
    const draft = this.store.getDraft(input.draftId);
    if (!draft)
      throw new WaError("NOT_FOUND", t("misc.waService.discardDraftNotFound", { id: input.draftId }));
    if (draft.status !== "pending")
      throw new WaError(
        "INVALID_INPUT",
        t("misc.waService.discardDraftNotPending", { id: draft.id, status: draft.status }),
      );
    this.store.setDraftStatus(draft.id, "discarded");
    return { ok: true };
  }

  // --- grupos (admin: modo send) ---------------------------------------------

  private async resolveGroup(chat: string): Promise<ResolvedChat> {
    const resolved = await this.resolver.resolve(chat);
    if (jidKind(resolved.jid) !== "group") {
      throw new WaError("INVALID_INPUT", t("misc.waService.notGroupChat", { jid: resolved.jid }));
    }
    return resolved;
  }

  private participantJid(value: string): string {
    if (isJid(value)) return stripDevice(value);
    if (looksLikePhone(value)) return phoneToJid(value);
    throw new WaError("INVALID_INPUT", t("misc.waService.participantInvalid", { value }));
  }

  async createGroup(input: GroupCreateInput): Promise<GroupInfo> {
    const ctx: AuditContext = {
      action: "",
      chatJid: null,
      detail: `participants=${input.participants.length}`,
      outcome: "ok",
    };
    return this.mutate("send_group_create", ctx, async () => {
      this.policy.assertMode("send", "send_group_create");
      if (!this.policy.config.allowGroups) {
        throw new WaError("POLICY_DENIED", t("misc.waService.groupCreateDenied"), {
          setting: "policy.allowGroups",
        });
      }
      const jids = input.participants.map((p) => this.participantJid(p));
      for (const jid of jids) this.policy.assertRecipientAllowed(jid, jidKind(jid));
      // Creating a group also waits for the owner's yes, with the name and the participants.
      const card = this.policy.groupSendConfirmationRequired();
      const body = card
        ? createGroupBody(
            input.subject,
            jids.map((j) => this.personLabel(j)),
          )
        : null;
      if (this.policy.isDryRun()) {
        ctx.outcome = "dry_run";
        throw new WaError("UNSUPPORTED", t("misc.waService.groupCreateDryRun"), { outcome: "dry_run" });
      }
      this.requireConnected();
      if (body !== null) {
        await this.confirmGroupSend({
          jid: "",
          name: input.subject,
          action: "group_create",
          body,
          payload: { subject: input.subject, participants: jids },
        });
      }
      await this.holdSlot(ctx, "group:create", () => {
        this.policy.assertMode("send", "send_group_create");
        for (const jid of jids) this.policy.assertRecipientAllowed(jid, jidKind(jid));
      });
      const group = await this.callDriver(() => this.driver.groupCreate(input.subject, jids));
      this.store.upsertGroups([group]);
      ctx.chatJid = group.jid;
      return group;
    });
  }

  async updateGroupParticipants(input: {
    chat: string;
    participants: string[];
    action: GroupParticipantAction;
  }): Promise<{ ok: true }> {
    return this.groupAdmin(
      "send_group_participants",
      input.chat,
      `action=${input.action} count=${input.participants.length}`,
      async (jid) => {
        const jids = input.participants.map((p) => this.participantJid(p));
        if (input.action === "add") for (const p of jids) this.policy.assertRecipientAllowed(p, jidKind(p));
        return {
          card: () =>
            participantsBody(
              input.action,
              jids.map((p) => this.personLabel(p)),
            ),
          payload: { action: input.action, participants: jids },
          execute: async () => {
            await this.callDriver(() => this.driver.groupParticipants(jid, jids, input.action));
          },
        };
      },
    );
  }

  async updateGroup(input: { chat: string; subject?: string; description?: string }): Promise<{ ok: true }> {
    return this.groupAdmin(
      "send_group_update",
      input.chat,
      `subject=${input.subject !== undefined} description=${input.description !== undefined}`,
      async (jid) => {
        if (input.subject === undefined && input.description === undefined) {
          throw new WaError("INVALID_INPUT", t("misc.waService.updateNeedsField"));
        }
        return {
          card: () => groupUpdateBody(input),
          payload: { subject: input.subject ?? null, description: input.description ?? null },
          execute: async () => {
            await this.callDriver(() =>
              this.driver.groupUpdate(jid, { subject: input.subject, description: input.description }),
            );
            const group = this.store.getGroup(jid);
            if (group)
              this.store.upsertGroups([
                {
                  ...group,
                  subject: input.subject ?? group.subject,
                  description: input.description ?? group.description,
                },
              ]);
          },
        };
      },
    );
  }

  async leaveGroup(input: { chat: string }): Promise<{ ok: true }> {
    return this.groupAdmin("send_group_leave", input.chat, "", async (jid) => ({
      card: () => t("misc.waService.leaveGroupCard"),
      payload: { leave: true },
      execute: async () => {
        await this.callDriver(() => this.driver.groupLeave(jid));
      },
    }));
  }

  async getGroupInviteLink(input: { chat: string }): Promise<{ url: string }> {
    const ctx: AuditContext = { action: "", chatJid: null, detail: null, outcome: "ok" };
    return this.mutate("group_invite_link", ctx, async () => {
      this.policy.assertMode("send", "group_invite_link");
      const { jid } = await this.resolveGroup(input.chat);
      ctx.chatJid = jid;
      // The link is a credential to join the group: it follows the same rule as the other group entry points.
      this.policy.assertRecipientAllowed(jid, "group");
      this.requireConnected();
      const code = await this.callDriver(() => this.driver.groupInviteCode(jid));
      return { url: `https://chat.whatsapp.com/${code}` };
    });
  }

  /**
   * Group administration: `send` mode, allowed group (`allowGroups` + allowlist), dry-run.
   * `prepare` validates the input and returns the execution.
   */
  private async groupAdmin(
    action: "send_group_participants" | "send_group_update" | "send_group_leave",
    chat: string,
    detail: string,
    prepare: (jid: string) => Promise<GroupAdminStep>,
  ): Promise<{ ok: true }> {
    const ctx: AuditContext = { action: "", chatJid: null, detail: detail || null, outcome: "ok" };
    return this.mutate(action, ctx, async () => {
      this.policy.assertMode("send", action);
      const resolved = await this.resolveGroup(chat);
      const { jid } = resolved;
      ctx.chatJid = jid;
      // Administering the group is visible to all its members: with conditional release, it also gets a card.
      const card = this.needsGroupCard(jid);
      this.policy.assertRecipientAllowed(jid, "group", { ownerConfirmsEach: card });
      const step = await prepare(jid);
      const body = card ? step.card() : null;
      if (this.policy.isDryRun()) {
        ctx.outcome = "dry_run";
        return { ok: true } as const;
      }
      this.requireConnected();
      if (body !== null) {
        await this.confirmGroupSend({
          jid,
          name: resolved.name,
          action: GROUP_ADMIN_ACTIONS[action],
          body,
          payload: step.payload,
        });
      }
      await this.holdSlot(ctx, jid, () => {
        this.policy.assertMode("send", action);
        this.recheckRecipient(jid, card, "group");
      });
      await step.execute();
      return { ok: true } as const;
    });
  }

  // --- administration --------------------------------------------------------

  async getPolicy(): Promise<PolicyConfig> {
    return structuredClone(this.policy.config);
  }

  async listAudit(input: { limit?: number } = {}): Promise<AuditEntry[]> {
    return this.store.listAudit(input.limit ?? 50);
  }

  // --- infraestrutura interna --------------------------------------------------

  private requireMessage(chatJid: string, id: string): Message {
    const message = this.store.getMessage(chatJid, id);
    if (!message) {
      throw new WaError("NOT_FOUND", t("misc.waService.messageNotFound", { id, chat: chatJid }));
    }
    return message;
  }

  /** Dedicated method: avoids TS type narrowing in async flows that change `state`. */
  private isConnected(): boolean {
    return this.state === "connected";
  }

  private requireConnected(): void {
    if (this.isConnected()) return;
    if (this.state === "logged_out") {
      throw new WaError("LOGGED_OUT", t("misc.waService.loggedOut"), { state: this.state });
    }
    throw new WaError(
      "NOT_CONNECTED",
      this.state === "awaiting_login"
        ? t("misc.waService.notConnected.awaitingLogin", { state: this.state })
        : t("misc.waService.notConnected.retry", { state: this.state }),
      { state: this.state },
    );
  }

  /** Driver errors become `DRIVER_ERROR`; `WaError` passes through unchanged. */
  private async callDriver<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof WaError) throw error;
      throw new WaError(
        "DRIVER_ERROR",
        `WhatsApp driver error: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // --- group send confirmation ------------------------------------------------

  /** The destination is a group and group release is conditional: this send needs the owner's yes. */
  private needsGroupCard(jid: string): boolean {
    return jidKind(jid) === "group" && this.policy.groupSendConfirmationRequired(jid);
  }

  /**
   * Revalidation after the jitter (the policy may have been reloaded). A group send that did not go through the card
   * does not leave if the confirmation was turned on in that interval.
   */
  private recheckRecipient(jid: string, confirmed: boolean, kind: JidKind = jidKind(jid)): void {
    if (!confirmed && this.needsGroupCard(jid)) {
      throw new WaError("POLICY_DENIED", t("misc.waService.groupSendUnconfirmed"), {
        reason: "group_send_unconfirmed",
      });
    }
    this.policy.assertRecipientAllowed(jid, kind, { ownerConfirmsEach: confirmed });
  }

  /**
   * Person on the card: the whole number first (never cut) and then the name with its source marked: the owner's
   * alias, saved name, verified business name or the name the person chose themselves.
   */
  private personLabel(jid: string): string {
    const contact = this.store.getContact(jid);
    const phone = jidToPhone(jid) ?? contact?.phone ?? null;
    const number = phone ? `+${phone}` : jid;
    const named: [string | null | undefined, PersonNameSource][] = [
      [contact?.alias, "alias"],
      [contact?.name, "saved"],
      [contact?.verifiedName, "verified"],
      [contact?.pushName, "self_declared"],
    ];
    const found = named.find(([name]) => typeof name === "string" && name.trim() !== "");
    return personLine({ number, name: found?.[0] ?? null, source: found?.[1] ?? null });
  }

  /** Source chat of a forward: the group with its differentiator, or the person by number. */
  private chatLabel(chat: ResolvedChat): string {
    if (jidKind(chat.jid) === "group") {
      return t("misc.waService.chatLabel.group", {
        group: groupLabel(chat.name, chat.jid, this.store.getGroup(chat.jid)?.participants.length ?? null),
      });
    }
    if (this.isSelfChat(chat.jid)) return t("misc.waService.chatLabel.ownChat");
    return t("misc.waService.chatLabel.person", { person: this.personLabel(chat.jid) });
  }

  /** Message quoted by a reply to the group: author and excerpt. */
  private replyContext(chatJid: string, messageId: string | undefined): ReplyContext | null {
    if (messageId === undefined) return null;
    const quotedMessage = this.store.getMessage(chatJid, messageId);
    if (!quotedMessage) return null;
    return {
      author: quotedMessage.fromMe ? "you" : this.personLabel(quotedMessage.senderJid ?? chatJid),
      kind: quotedMessage.kind,
      text: quotedMessage.text,
    };
  }

  /** Private folder for the media copies of group sends. */
  private groupMediaDir(): string {
    return join(this.paths.stateDir, GROUP_MEDIA_DIRNAME);
  }

  /**
   * Other known groups or chats with the same normalized name. Counts only what the local database knows; a
   * namesake the daemon never saw does not show up.
   */
  private sameNameCount(name: string | null, jid: string): number {
    const norm = name ? normalizedName(name) : "";
    if (norm === "") return 0;
    const others = new Set<string>();
    try {
      for (const g of this.store.listGroups(name ?? "", 500)) {
        if (g.jid !== jid && normalizedName(g.subject) === norm) others.add(g.jid);
      }
      for (const c of this.store.queryChats({ nameLike: name ?? "", limit: 500 })) {
        if (c.jid !== jid && c.name && normalizedName(c.name) === norm) others.add(c.jid);
      }
    } catch {
      return 0;
    }
    return others.size;
  }

  /**
   * Sends the card to the owner and waits. Only `approved` with the same hash lets the send proceed; any other
   * outcome throws, and nothing is sent. The approval is for this group, this action and this content, once: another
   * send, even an identical one, asks for another card. No actor, bypass mode or pre-authorization goes around it.
   */
  private async confirmGroupSend(card: {
    jid: string;
    name: string | null;
    action: GroupSendAction;
    body: string;
    payload: unknown;
    preview?: GroupSendPreview | null;
  }): Promise<void> {
    const confirmer = this.groupConfirmer;
    if (!confirmer) {
      throw new WaError("POLICY_DENIED", t("misc.waService.groupVerdict.noConfirmer"), {
        reason: "group_send_confirmation_unavailable",
      });
    }
    const contentHash = groupCardHash({
      groupJid: card.jid,
      action: card.action,
      body: card.body,
      payload: card.payload,
    });
    const actor = this.actorKind();
    const verdict = await confirmer.confirm(
      {
        groupJid: card.jid,
        groupLabel:
          card.jid === ""
            ? `"${oneLine(card.name ?? "", 80)}"`
            : groupLabel(card.name, card.jid, this.store.getGroup(card.jid)?.participants.length ?? null),
        groupWarning: sameNameWarning(this.sameNameCount(card.name, card.jid), card.jid === ""),
        preview: card.preview ?? null,
        action: card.action,
        body: card.body,
        contentHash,
        actor: actor === "daemon" ? "daemon" : actor,
        runId: currentRunId(),
      },
      currentCallSignal(),
    );
    const newGroup = card.jid === "";
    switch (verdict.kind) {
      case "approved":
        if (verdict.contentHash !== contentHash) {
          throw new WaError("INTERNAL", t("misc.waService.groupVerdict.hashMismatch"), {
            reason: "group_send_hash_mismatch",
          });
        }
        return;
      case "adjust":
        throw new WaError(
          "INVALID_INPUT",
          newGroup
            ? t("misc.waService.groupVerdict.adjust.newGroup")
            : t("misc.waService.groupVerdict.adjust.thisGroup"),
          { reason: "group_send_adjust", ownerAdjustment: verdict.instruction },
        );
      case "adjust_with_assistant":
        throw new WaError(
          "POLICY_DENIED",
          newGroup
            ? t("misc.waService.groupVerdict.ownerAdjusting.newGroup")
            : t("misc.waService.groupVerdict.ownerAdjusting.thisGroup"),
          { reason: "group_send_owner_adjusting" },
        );
      case "declined":
        throw new WaError(
          "POLICY_DENIED",
          newGroup
            ? t("misc.waService.groupVerdict.declined.newGroup")
            : t("misc.waService.groupVerdict.declined.thisGroup"),
          { reason: "group_send_declined" },
        );
      case "expired":
        throw new WaError(
          "POLICY_DENIED",
          newGroup
            ? t("misc.waService.groupVerdict.expired.newGroup")
            : t("misc.waService.groupVerdict.expired.thisGroup"),
          { reason: "group_send_unanswered" },
        );
      case "cancelled":
        throw new WaError(
          "POLICY_DENIED",
          newGroup
            ? t("misc.waService.groupVerdict.cancelled.newGroup")
            : t("misc.waService.groupVerdict.cancelled.thisGroup"),
          { reason: "group_send_cancelled" },
        );
      case "refused":
        throw new WaError("POLICY_DENIED", t(GROUP_REFUSAL_KEY[verdict.reason]), {
          reason: `group_send_${verdict.reason}`,
        });
    }
  }

  /**
   * Human gate: only for a human actor. An agent was already blocked by each action's rule (or authorized by the
   * owner's configuration, such as `agentMayConfirmDrafts`), so the dialog does not apply to it.
   */
  private async requireHuman(
    action: "logout" | "alias.set" | "alias.remove" | "draft.confirm",
    details: Record<string, string | number | boolean>,
  ): Promise<void> {
    if (!this.humanGate || this.isAgentActor()) return;
    const actor = this.actorKind();
    await this.humanGate.require(action, details, actor === "cli" || actor === "mcp" ? actor : "unknown");
  }

  /** Agent (`mcp` or `assistant`): `assistant` never has more rights than `mcp` in owner-only actions. */
  private isAgentActor(): boolean {
    const actor = this.actorKind();
    return actor === "mcp" || actor === "assistant";
  }

  /** Actor of the call in progress (`runWithActor`) or the service default. */
  private actorKind(): AuditEntry["actor"] {
    return currentActor() ?? this.defaultActor;
  }

  /**
   * Reserves the send slot, revalidates the policy (`recheck`) after the jitter and, before any external effect,
   * writes the audit `pending` row. If the write fails, the send is aborted (fail closed): without proof or
   * counting, nothing is sent.
   */
  private async holdSlot(ctx: AuditContext, chatJid: string, recheck: () => void): Promise<void> {
    const slot = await this.policy.acquireSendSlot(chatJid);
    ctx.slots = [...(ctx.slots ?? []), slot];
    // The jitter sleeps a few seconds and the policy may have been reloaded in that interval (a reload swaps the
    // engine): mode and allowlist are checked again, on the current engine, before any external effect.
    recheck();
    try {
      ctx.pendingId = this.store.appendAudit({
        at: this.now(),
        action: ctx.action,
        chatJid: ctx.chatJid ?? chatJid,
        actor: this.actorKind(),
        outcome: "pending",
        detail: ctx.detail,
      });
    } catch (error) {
      this.log.error(
        { err: error instanceof Error ? error.message : String(error), action: ctx.action },
        "audit pending write failed; send aborted",
      );
      throw new WaError("INTERNAL", t("misc.waService.auditUnavailable"));
    }
  }

  /**
   * Runs a write and audits it (metadata only). The original error is always rethrown.
   * Sends write `pending` beforehand (see `holdSlot`) and here the same row is finalized.
   */
  private async mutate<T>(action: string, ctx: AuditContext, run: () => Promise<T>): Promise<T> {
    ctx.action = action;
    try {
      const result = await run();
      this.audit(ctx, ctx.outcome, ctx.detail);
      return result;
    } catch (error) {
      if (error instanceof WaError && (error.code === "POLICY_DENIED" || error.code === "RATE_LIMITED")) {
        this.audit(ctx, "denied", `code=${error.code} ${error.message}`);
      } else {
        const code = error instanceof WaError ? error.code : "INTERNAL";
        this.audit(
          ctx,
          ctx.outcome === "dry_run" ? "dry_run" : "error",
          `code=${code}${ctx.detail ? ` ${ctx.detail}` : ""}`,
        );
      }
      throw error;
    } finally {
      for (const slot of ctx.slots ?? []) slot.release();
    }
  }

  /**
   * Records the outcome: updates the `pending` row (if any) or inserts a new one. A failure here is logged at
   * error level and never hides the action's result; a `pending` row that is not finalized keeps counting
   * toward the rate limit.
   */
  private audit(ctx: AuditContext, outcome: AuditEntry["outcome"], detail: string | null): void {
    try {
      if (ctx.pendingId !== undefined) {
        this.store.updateAudit(ctx.pendingId, { outcome, detail });
      } else {
        this.store.appendAudit({
          at: this.now(),
          action: ctx.action,
          chatJid: ctx.chatJid,
          actor: this.actorKind(),
          outcome,
          detail,
        });
      }
    } catch (error) {
      this.log.error(
        {
          err: error instanceof Error ? error.message : String(error),
          action: ctx.action,
          pending: ctx.pendingId !== undefined,
        },
        "audit write failed",
      );
    }
  }
}

/** Text that explains to whoever listens to WhatsApp why the own chat does not show up in `wait`/`new`. */
export function selfChatRoutedNotice(): string {
  return t("misc.waService.selfChatRoutedNotice");
}

function withSelfChatNotice(
  result: NewMessagesResult,
  hidden: string | null,
  requested: string | undefined,
): NewMessagesResult {
  if (hidden === null || (requested !== undefined && requested !== hidden)) return result;
  return { ...result, notice: selfChatRoutedNotice() };
}
