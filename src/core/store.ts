/**
 * `Store` is the local persistence (SQLite via `node:sqlite`): chats, contacts, groups,
 * messages (with FTS5), drafts and audit. Synchronous by the nature of `node:sqlite`.
 * Messages get a monotonic `seq` assigned on upsert (the "new messages" cursor).
 */
import type { Alias, AuditEntry, Chat, Contact, Draft, GroupInfo, Message } from "./types.js";

export interface MessageQuery {
  chatJid?: string;
  /** Only messages before this instant. With `beforeSeq`, the cut is the pair (timestamp, seq): ties are not lost. */
  before?: number;
  beforeSeq?: number;
  after?: number;
  fromMe?: boolean;
  kind?: string;
  sinceSeq?: number;
  /** Ignores messages that came from history sync batches (they are not "new"). */
  excludeHistory?: boolean;
  limit: number;
  order?: "asc" | "desc"; // default desc (most recent first)
}

export interface ChatQuery {
  unreadOnly?: boolean;
  kind?: "user" | "group";
  nameLike?: string;
  limit: number;
  /** Chats with lastMessageAt lower than this (pagination). */
  beforeLastMessageAt?: number;
  /** Cursor tie-break: with an equal `beforeLastMessageAt`, only chats with a greater `jid` (ascending jid order). */
  afterJid?: string;
}

export interface Store {
  close(): void;

  upsertChats(chats: (Partial<Chat> & { jid: string })[]): void;
  getChat(jid: string): Chat | null;
  queryChats(q: ChatQuery): Chat[];

  upsertContacts(contacts: Contact[]): void;
  getContact(jid: string): Contact | null;
  searchContacts(query: string, limit: number): Contact[];
  /**
   * Resolves a name/phone to candidate chats (for the `chat` parameter). With `aliases: false`
   * the owner's aliases do not take part (used when creating an alias, which cannot point to another one).
   */
  findChatCandidates(text: string, limit: number, options?: { aliases?: boolean }): Chat[];

  /** Creates or replaces a chat's alias (unique by normalized name, accent-free and case-insensitive). */
  setAlias(alias: string, jid: string, createdAt: number): void;
  /** Removes the alias; returns whether it existed. */
  removeAlias(alias: string): boolean;
  listAliases(): Alias[];
  /** Exact alias for the text (normalized internally), or null. */
  resolveAlias(text: string): Alias | null;

  upsertGroups(groups: GroupInfo[]): void;
  getGroup(jid: string): GroupInfo | null;
  listGroups(query: string | undefined, limit: number): GroupInfo[];

  /**
   * Inserts/updates and returns the messages with `seq` assigned. Idempotent by (chatJid,id).
   * `history=true` marks newly inserted messages as coming from history (durable; see `excludeHistory`).
   * An already existing message keeps its original mark. If the id already belongs to another sender (or to a
   * different `fromMe`), the new message is ignored (the original is kept) and does not appear in the result.
   */
  upsertMessages(messages: Omit<Message, "seq">[], opts?: { history?: boolean }): Message[];
  getMessage(chatJid: string, id: string): Message | null;
  queryMessages(q: MessageQuery): Message[];
  /** Neighbours by timestamp around a message. */
  messageContext(chatJid: string, id: string, before: number, after: number): Message[];
  /** Full-text search (FTS5), most relevant first. */
  searchMessages(query: string, chatJid: string | undefined, limit: number): Message[];
  patchMessage(
    chatJid: string,
    id: string,
    patch: Partial<Pick<Message, "text" | "edited" | "deleted" | "starred">>,
  ): void;
  applyReaction(chatJid: string, id: string, senderJid: string, emoji: string): void;
  setMediaPath(chatJid: string, id: string, localPath: string): void;
  latestSeq(): number;
  messageCount(): number;

  /**
   * Original message of the engine (opaque bytes), for post-restart operations. Limited retention:
   * `putRaw` ignores messages older than the window and `pruneRaw` removes those that left it.
   * With `owner`, a write over an original of another owner (different sender or `fromMe`) is refused and
   * returns `false`: the message id is chosen by the sender, so it must not overwrite someone else's.
   */
  putRaw(
    chatJid: string,
    id: string,
    raw: Uint8Array,
    timestampMs: number,
    owner?: { senderJid: string | null; fromMe: boolean },
  ): boolean;
  getRaw(chatJid: string, id: string): Uint8Array | null;
  deleteRaw(chatJid: string, id: string): void;
  /** Removes originals outside the retention window; returns how many were removed. */
  pruneRaw(nowMs: number): number;
  /** Deletes all the engine's originals (privacy on logout); returns how many were removed. */
  purgeRaw(): number;
  /**
   * Deletes the local data (chats, contacts, groups, messages, reactions, originals and drafts).
   * The audit log is kept. Does not touch the WhatsApp session.
   */
  purgeAll(): void;

  saveDraft(draft: Draft): void;
  getDraft(id: string): Draft | null;
  listDrafts(): Draft[];
  setDraftStatus(id: string, status: Draft["status"]): void;
  /**
   * Claims a `pending` draft by marking it `confirmed` in a single atomic statement. Returns `false` if it was
   * no longer pending (another confirmation won). This is what guarantees sending at most once.
   */
  claimDraft(id: string): boolean;
  expireDrafts(now: number): void;

  /** Stores the row and returns its `id` (to finish a `pending` entry with `updateAudit`). */
  appendAudit(entry: Omit<AuditEntry, "id">): number;
  updateAudit(id: number, patch: Pick<AuditEntry, "outcome" | "detail">): void;
  listAudit(limit: number): AuditEntry[];
  /** Count of `ok` or `pending` sends since `sinceMs` (for a rate limit that survives restarts). */
  countSends(sinceMs: number, chatJid?: string): number;
}
