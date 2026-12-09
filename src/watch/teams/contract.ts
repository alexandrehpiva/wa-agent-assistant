/**
 * Teams source of the watches: contract between the child-process reader (`teams events --follow`), the store and
 * the engine. The engine keeps speaking in WhatsApp "chat" and "seq"; a Teams chat enters it with a synthetic
 * reference (`teams:<account>:<chatId>`) in place of the JID, and each event gets a local, stable, increasing `seq`.
 * No message text passes through this contract towards the tables: the text only exists in memory, read at fire
 * time.
 */

/** Prefix of the Teams chat reference in place of the JID (`watch_targets.chat_jid`). */
export const TEAMS_REF_PREFIX = "teams:";

/** Account alias of the Teams CLI (its `ALIAS_PATTERN`). */
const ACCOUNT_ALIAS = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** Teams chat id (`19:...@thread.v2`, `19:<oid>_<oid>@unq.gbl.spaces`): structure, never interpretation. */
const CHAT_ID = /^\d{2}:[A-Za-z0-9._@:;=+-]{1,250}$/;

export interface TeamsChatRef {
  account: string;
  chatId: string;
}

/** Teams chat reference; refuses an account or chat outside the format (never builds an invalid reference). */
export function teamsChatRef(account: string, chatId: string): string {
  if (!ACCOUNT_ALIAS.test(account)) throw new Error("invalid Teams account alias");
  if (!CHAT_ID.test(chatId)) throw new Error("invalid Teams chat id");
  return `${TEAMS_REF_PREFIX}${account}:${chatId}`;
}

/** Reads a reference; `null` when it is not a Teams one or is outside the format. The chat id contains `:`. */
export function parseTeamsChatRef(ref: string): TeamsChatRef | null {
  if (!ref.startsWith(TEAMS_REF_PREFIX)) return null;
  const rest = ref.slice(TEAMS_REF_PREFIX.length);
  const cut = rest.indexOf(":");
  if (cut < 1) return null;
  const account = rest.slice(0, cut);
  const chatId = rest.slice(cut + 1);
  return ACCOUNT_ALIAS.test(account) && CHAT_ID.test(chatId) ? { account, chatId } : null;
}

export function isTeamsChatRef(ref: string): boolean {
  return parseTeamsChatRef(ref) !== null;
}

/** Teams chat types reported by the Teams CLI (its `ChatType`). */
export const TEAMS_CHAT_TYPES = [
  "oneOnOne",
  "group",
  "meeting",
  "channel",
  "team",
  "self",
  "unknown",
] as const;
export type TeamsChatType = (typeof TEAMS_CHAT_TYPES)[number];

/** Person = 1:1 conversation; the rest (group, meeting, channel) is a group for the mention filter. */
export function teamsKindOf(type: TeamsChatType): "person" | "group" {
  return type === "oneOnOne" ? "person" : "group";
}

/**
 * Teams event already validated against `teams/event@1`, reduced to what the engine needs. Without the message
 * text, the chat topic and the author name: all of that is third-party data and is only read at fire time, in
 * memory, through the `TeamsClient` port.
 */
export interface TeamsInboundEvent {
  /** Deduplication key of the Teams CLI (`<account>|<chat>|<message>|<version>|<type>`); opaque. */
  id: string;
  kind: "message.created" | "message.edited" | "message.deleted";
  account: string;
  chatId: string;
  chatType: TeamsChatType;
  /** Epoch in ms of `occurredAt`. */
  occurredAt: number;
  fromSelf: boolean;
  mentionsSelf: boolean;
}

/** A batch from the Teams CLI: the events and the cursor line that closes it. */
export interface TeamsEventBatch {
  account: string;
  events: TeamsInboundEvent[];
  /** Opaque cursor (up to a few KB), stored whole. */
  cursor: string;
  /** The source knows it lost events in this batch. */
  gap: boolean;
}

/** Notices the reader asks the owner to receive (once per episode, never in a loop). */
export const TEAMS_SOURCE_NOTICES = [
  /** `NOT_LOGGED_IN` or `AUTH_ERROR`: only the owner can log in again. */
  "login_expired",
  /** The batch arrived with `gap: true`: a message may be missing. */
  "gap",
  /** The Teams CLI refused the stored cursor: it restarted "from now". */
  "cursor_invalid",
  /** The Teams CLI spoke a contract version we do not know: it stopped. */
  "contract_changed",
  /** The child process does not start (missing command, repeated failure): it stopped retrying often. */
  "start_failed",
] as const;
export type TeamsSourceNotice = (typeof TEAMS_SOURCE_NOTICES)[number];

/** State persisted per account (survives a restart; it is what prevents a repeated notice). */
export interface TeamsSourceStore {
  /** The account's persisted cursor; `null` the first time (the Teams CLI starts "from now"). */
  loadCursor(account: string): string | null;
  /** Forgets the cursor (the Teams CLI refused it): the next start restarts "from now". */
  clearCursor(account: string): void;
  /** Was the notice of an episode already given? It only goes back to `false` when the source works again. */
  noticeGiven(account: string, notice: TeamsSourceNotice): boolean;
  markNotice(account: string, notice: TeamsSourceNotice): void;
  clearNotice(account: string, notice: TeamsSourceNotice): void;
}

/** What the reader needs from the rest of the daemon. */
export interface TeamsEventSink {
  /**
   * Handles the whole batch (deduplicates by id, applies it to the engine, stores the cursor) and only then
   * resolves. If it rejects, the reader does NOT advance: the same cursor is requested again and nothing is lost.
   */
  handleBatch(batch: TeamsEventBatch): Promise<void>;
  /** Asks the daemon to talk to the owner (fixed text, no third-party content). */
  notice(notice: TeamsSourceNotice, account: string): Promise<void>;
}

/** Message read at fire time, in memory only (third-party text: data). */
export interface TeamsMessageView {
  id: string;
  /** Epoch in ms. */
  at: number;
  /** Author display name (third-party data) or `null`. */
  author: string | null;
  fromSelf: boolean;
  text: string;
}

export interface TeamsChatInfo {
  id: string;
  type: TeamsChatType;
  /** Chat topic: third-party data, only so the owner can pick the chat when creating the watch. */
  topic: string | null;
}

/**
 * Result of a send through `teams send`, decided by the error CODE (never by the text):
 * - `sent`: it went out (code 0);
 * - `target_not_approved`: the Teams CLI refused because the chat is not in the account's approved list (only the
 *   owner approves);
 * - `refused`: refused BEFORE sending (sending off, limit, login, invalid input); `code` is the short reason;
 * - `uncertain`: it may have gone out (network, server, deadline, exit without a code): never resent on its own.
 */
export type TeamsSendResult =
  | { outcome: "sent" }
  | { outcome: "target_not_approved" }
  | { outcome: "refused"; code: string }
  | { outcome: "uncertain"; code: string };

/** Send through the Teams CLI (`teams send --stdin`): the text goes through stdin, never as an argument. */
export interface TeamsSender {
  send(account: string, chatId: string, text: string, signal?: AbortSignal): Promise<TeamsSendResult>;
}

/** Reading Teams through the Teams CLI (`teams chats`, `teams messages`), without a shell and with a minimal environment. */
export interface TeamsClient {
  listChats(account: string, signal?: AbortSignal): Promise<TeamsChatInfo[]>;
  /** Messages of the chat, from newest to oldest. */
  listMessages(
    account: string,
    chatId: string,
    limit: number,
    signal?: AbortSignal,
  ): Promise<TeamsMessageView[]>;
}
