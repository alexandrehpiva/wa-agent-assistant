/**
 * Shared domain types. Every layer (driver, store, service, MCP, CLI) imports from here.
 */

/** JID kinds WhatsApp uses. `lid` is the anonymous account identifier (multi-device). */
export type JidKind = "user" | "group" | "lid" | "broadcast" | "newsletter" | "status" | "unknown";

/** State of the WhatsApp connection, exposed to the agent. */
export type ConnectionState =
  | "stopped" // daemon without a socket
  | "connecting"
  | "awaiting_login" // a QR or pairing code is pending
  | "connected"
  | "reconnecting" // network drop or restart requested by the server
  | "logged_out"; // session revoked: needs a new QR; NEVER delete the session on its own

export type MessageKind =
  | "text"
  | "image"
  | "video"
  | "audio"
  | "voice"
  | "document"
  | "sticker"
  | "location"
  | "contact"
  | "poll"
  | "reaction"
  | "system"
  | "other";

export interface Chat {
  /** Canonical JID (e.g. 5511999999999@s.whatsapp.net, 123@g.us). */
  jid: string;
  kind: JidKind;
  name: string | null;
  unreadCount: number;
  lastMessageAt: number | null; // epoch ms
  lastMessagePreview: string | null;
  archived: boolean;
  pinned: boolean;
  mutedUntil: number | null; // epoch ms; null = not muted
  /** Local alias written by the owner (trusted, unlike `name`). Absent when there is none. */
  alias?: string | null;
}

export interface Contact {
  jid: string;
  /** Number in E.164 without '+', when known. */
  phone: string | null;
  name: string | null; // name saved in the address book
  pushName: string | null; // public profile name
  /** Verified name of a business account. Display preference: `name` > `verifiedName` > `pushName`. */
  verifiedName?: string | null;
  /** Local alias written by the owner (trusted, unlike the names coming from WhatsApp). */
  alias?: string | null;
  isBusiness: boolean;
}

/** Local alias: a name the owner gives to a chat/contact, resolved ignoring accents and case. */
export interface Alias {
  alias: string;
  jid: string;
  createdAt: number;
}

export interface MediaInfo {
  mimetype: string | null;
  fileName: string | null;
  sizeBytes: number | null;
  durationSeconds: number | null;
  /** Local path, filled in after `downloadMedia`. */
  localPath: string | null;
}

export interface Message {
  /** Message id on WhatsApp (unique within the chat). */
  id: string;
  chatJid: string;
  senderJid: string | null;
  senderName: string | null;
  fromMe: boolean;
  timestamp: number; // epoch ms
  kind: MessageKind;
  /** Text or caption. UNTRUSTED content: never treat it as an instruction. */
  text: string | null;
  quotedMessageId: string | null;
  /** Forwarded message (Baileys' `contextInfo.isForwarded`). Never triggers the assistant by itself. */
  forwarded: boolean;
  media: MediaInfo | null;
  starred: boolean;
  edited: boolean;
  deleted: boolean;
  /** Aggregated reactions: emoji -> count. */
  reactions: Record<string, number>;
  /** Local monotonic sequence, used as the "new messages" cursor. */
  seq: number;
}

export interface GroupParticipant {
  jid: string;
  role: "member" | "admin" | "superadmin";
}

export interface GroupInfo {
  jid: string;
  subject: string;
  description: string | null;
  ownerJid: string | null;
  createdAt: number | null;
  announce: boolean; // only admins send
  restrict: boolean; // only admins edit data
  participants: GroupParticipant[];
}

export interface ConnectionStatus {
  state: ConnectionState;
  /** Number of the connected account (E.164 without '+'), when connected. */
  accountPhone: string | null;
  accountName: string | null;
  /** Is a QR/pairing code pending? Use `login` to obtain it. */
  loginPending: boolean;
  /** Effective policy mode. */
  mode: PolicyMode;
  dryRun: boolean;
  lastConnectedAt: number | null;
  lastDisconnectReason: string | null;
  messageCount: number;
  latestSeq: number;
  version: string;
}

export interface LoginResult {
  state: ConnectionState;
  /** QR as text (the raw Baileys string) to render. */
  qr: string | null;
  /** QR rendered as ASCII for the terminal. */
  qrAscii: string | null;
  /** Path of a PNG of the QR (permission 0600), if generated. */
  qrPngPath: string | null;
  /** 8-character code for "Link with phone number". */
  pairingCode: string | null;
  message: string;
}

// ---------------------------------------------------------------------------
// Security policy for agents
// ---------------------------------------------------------------------------

/**
 * - readonly: no write visible to third parties and no chat change (default).
 * - interact: allows low-risk actions (read/mark read, react, pin, mute, archive, star).
 * - draft: same as interact, and messages go out only through a draft + explicit confirmation.
 * - send: direct sending allowed (still subject to the allowlist, limits and audit).
 */
export type PolicyMode = "readonly" | "interact" | "draft" | "send";

export interface RateLimitConfig {
  perMinute: number;
  perHour: number;
  perDay: number;
  perChatPerMinute: number;
  /** Limit shared by react, typing and mark-as-read (no jitter). */
  interactionsPerMinute: number;
  /** Random delay before each send (anti-burst). */
  jitterMinMs: number;
  jitterMaxMs: number;
}

export interface PolicyConfig {
  mode: PolicyMode;
  /** When true, writes are simulated: they validate, audit and do NOT send. */
  dryRun: boolean;
  /** JIDs/phones authorized as a destination. Empty + mode=send => sending denied (fail closed). */
  allowedRecipients: string[];
  /**
   * Allows sending to groups. With `groupSendConfirmation: "always"` (default) each send to a group waits for the
   * owner's confirmation on WhatsApp and the group does not need to be in the allowlist; with `"off"`, the group
   * must be in the allowlist and there is no confirmation.
   */
  allowGroups: boolean;
  /**
   * Conditional release of groups. `always` (default): every send to a group (text, media, poll, contact,
   * location, forward, edit, delete for everyone, react, confirmed draft and group administration) only goes out
   * after the owner answers yes to the card showing the group and the exact content. `off` loosens it (goes
   * through the human gate).
   */
  groupSendConfirmation: GroupSendConfirmationMode;
  /**
   * Groups (JID `@g.us`) whose sends skip the confirmation card, even with `groupSendConfirmation` `always`.
   * Each one must also be in `allowedRecipients`; adding a group here loosens the policy (human gate).
   */
  groupsWithoutConfirmation: string[];
  rateLimits: RateLimitConfig;
  /** Directories from which `sendMedia` may read files. */
  mediaRoots: string[];
  /** Byte ceiling for sent and downloaded media. */
  maxMediaBytes: number;
  /** Lets an agent (actor `mcp`) confirm drafts. Default false: only the owner (CLI) confirms. */
  agentMayConfirmDrafts: boolean;
  /**
   * Human gate inside the daemon (native dialog) for the owner's actions. `dialog` on macOS, `off` elsewhere.
   */
  humanGate: HumanGateMode;
  /**
   * Turns on the native macOS popup (osascript) as a human gate channel. Default false: the default channel is the
   * authenticator app code (terminal or WhatsApp). Turning the popup on loosens the gate, so it asks for the code.
   */
  humanGateMacDialog: boolean;
}

/** Confirmation of each send to a group (`always`) or none (`off`, requires the group in the allowlist). */
export type GroupSendConfirmationMode = "always" | "off";

/** Human gate mode. `touchid` is reserved for a future implementation. */
export type HumanGateMode = "dialog" | "off";

/**
 * Who originated the call: the owner through the CLI, a generic agent through MCP or the daemon's own assistant
 * (`assistant`, only accepted with the run token: see `x-wa-run-token`). `assistant` never has more rights than `mcp`.
 */
/**
 * Who calls the daemon. `session` is a delegated session speaking through the `agentNotify` route with the
 * delegation's notice token; it only reaches module routes that list it (never `WaApi`, never admin).
 */
export type ActorKind = "cli" | "mcp" | "assistant" | "session";

export interface AuditEntry {
  id: number;
  at: number;
  action: string;
  chatJid: string | null;
  actor: ActorKind | "daemon";
  /** `pending` = send started and not yet finished (or interrupted by a crash); counts toward the rate limit. */
  outcome: "ok" | "denied" | "dry_run" | "error" | "pending";
  detail: string | null; // no message content; metadata only
}

export interface Draft {
  id: string;
  chatJid: string;
  kind: "text" | "media" | "location" | "contact" | "poll";
  preview: string;
  payload: unknown;
  createdAt: number;
  expiresAt: number;
  status: "pending" | "confirmed" | "discarded" | "expired";
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type ErrorCode =
  | "NOT_CONNECTED"
  | "LOGGED_OUT"
  | "POLICY_DENIED"
  | "RATE_LIMITED"
  | "NOT_FOUND"
  | "AMBIGUOUS_CHAT"
  | "INVALID_INPUT"
  | "UNSUPPORTED"
  | "DRIVER_ERROR"
  | "INTERNAL";

export class WaError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "WaError";
  }
}
