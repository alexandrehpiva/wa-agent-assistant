/**
 * Ports of the conversation and chat storage (ADR 0006). One `conversations` row per channel holds the state of the
 * assistant's session with the owner on that channel; the web channel keeps its messages, a numbered journal of
 * structural events and its file index in three more tables. The implementation lives in the assistant's encrypted
 * database (`agent/store/conversations.ts`); the `web-channel` module reaches it only through these types. This file
 * declares types only and imports nothing but the shared contract.
 */
import type {
  ChannelId,
  ChatCard,
  ChatFlag,
  ChatMessage,
  ChatPendingRef,
  ChatSearchResult,
  ConversationId,
  FileRef,
} from "@wa-agent/contracts";

// ---- conversations -------------------------------------------------------------------------------

/** The state of one conversation: the Claude session the owner talks to on a channel, and the continuity summary. */
export interface ConversationRecord {
  /** `whatsapp` or `web`; also the id of the channel. */
  id: ConversationId;
  channel: ChannelId;
  claudeSessionId: string | null;
  sessionStartedAt: number | null;
  /** Turns the Claude session has recorded; `--resume` only applies above zero. */
  sessionTurns: number;
  sessionLastTotalCost: number;
  /** The persona version the session was started with; a change rotates the session. */
  personaVersion: number;
  /** Hash of the memory block already sent in this session, so the next turn sends only what changed. */
  memoryHashSent: string | null;
  /** When the last turn of this conversation ended; the idle rotation reads it. */
  lastActivityAt: number | null;
  /** Hash of the channel's own instructions the session started with (the web channel sets it); `null` when none. */
  instructionsHash: string | null;
  /** The session read third-party text; a tainted session is not resumed. */
  tainted: boolean;
  /** Context use Claude reported at the end of the last turn, in percent; `null` when it did not. */
  contextPercent: number | null;
  summaryText: string | null;
  summaryAt: number | null;
  /** The owner corrected the summary. */
  summaryEdited: boolean;
}

export type ConversationPatch = Partial<Omit<ConversationRecord, "id" | "channel">>;

export interface ConversationStateStore {
  /** The conversation, or `null` when it was never created (`web` exists only once the channel is on). */
  get(id: ConversationId): ConversationRecord | null;
  /** The conversation, created empty when it does not exist yet. */
  ensure(id: ConversationId): ConversationRecord;
  /** Writes the given fields and returns the row. The row must exist (use `ensure`). */
  patch(id: ConversationId, patch: ConversationPatch): ConversationRecord;
}

// ---- messages -------------------------------------------------------------------------------------

/** What a caller gives to store a message; the store adds `seq`, and `pinnedAt` and `flags` start empty. */
export type NewChannelMessage = Omit<ChatMessage, "id" | "seq" | "pinnedAt" | "flags" | "replyTos"> & {
  id?: string;
  /** Every quoted message in order; absent means `replyTo` alone (or none). When given it wins over `replyTo`. */
  replyTos?: ChatMessage["replyTos"];
};

export interface InsertedMessage {
  message: ChatMessage;
  /** The `clientId` was already stored for this conversation: nothing was written and `message` is the earlier one. */
  duplicate: boolean;
}

export interface MessagePage {
  /** In ascending `seq` order. */
  messages: ChatMessage[];
  /** There are older messages than the first of the page. */
  hasMore: boolean;
}

export interface ChannelMessageStore {
  /** Stores a message with the next `seq` of the conversation. A repeated `clientId` is answered with the first message. */
  insert(conversationId: ConversationId, message: NewChannelMessage): InsertedMessage;
  get(conversationId: ConversationId, id: string): ChatMessage | null;
  findByClientId(conversationId: ConversationId, clientId: string): ChatMessage | null;
  /** The newest `limit` messages with `seq` below `beforeSeq` (all when absent), ascending. */
  page(conversationId: ConversationId, input: { beforeSeq?: number; limit: number }): MessagePage;
  /** Changes the parts of a message that can change after it is stored; `false` when the message does not exist. */
  update(
    conversationId: ConversationId,
    id: string,
    fields: { text?: string; cards?: ChatCard[]; attachments?: FileRef[]; pendingRefs?: ChatPendingRef[] },
  ): boolean;
  /** Pins (`at` set) or unpins (`null`) a message; `false` when it does not exist. */
  setPinned(conversationId: ConversationId, id: string, at: number | null): boolean;
  pinned(conversationId: ConversationId): ChatMessage[];
  /** Replaces the flags of a message (stored in the order of `CHAT_FLAGS`); `false` when it does not exist. */
  setFlags(conversationId: ConversationId, id: string, flags: readonly ChatFlag[]): boolean;
  /** The messages that carry `flag`, newest first, at most `limit`. */
  flagged(conversationId: ConversationId, flag: ChatFlag, limit: number): ChatMessage[];
  /** Case-insensitive substring search over the text, newest first. The query is text, never a pattern. */
  search(conversationId: ConversationId, input: { query: string; limit: number }): ChatSearchResult[];
}

// ---- journal --------------------------------------------------------------------------------------

/** One structural event of the journal; `seq` is its id in the conversation, with no gap. Text deltas are never stored. */
export interface JournalEntry {
  conversationId: ConversationId;
  seq: number;
  type: string;
  payload: unknown;
  at: number;
}

export interface ChannelEventStore {
  /** Appends the event with the next `seq` of the conversation (the previous one plus one, never a gap). */
  append(conversationId: ConversationId, event: { type: string; payload: unknown; at: number }): JournalEntry;
  /** Entries with `seq` above `afterSeq`, ascending. */
  after(conversationId: ConversationId, afterSeq: number, limit?: number): JournalEntry[];
  /** The `seq` of the last entry, or 0 when there is none. */
  lastSeq(conversationId: ConversationId): number;
  /**
   * Deletes entries older than the cutoff, keeping the newest one of each conversation so the numbering never goes
   * back. Returns how many were deleted.
   */
  prune(olderThanMs: number): number;
}

// ---- files ----------------------------------------------------------------------------------------

/** The index row of a stored file. The bytes live on disk under their hash; see `core/file-store.ts`. */
export interface ChannelFileRecord extends FileRef {
  conversationId: ConversationId;
  messageId: string | null;
  createdAt: number;
  lastUsedAt: number;
}

export interface ChannelFileStore {
  insert(record: ChannelFileRecord): void;
  get(id: string): ChannelFileRecord | null;
  /** Files of a conversation, newest first, those created before `before` (epoch ms), optionally of one kind. */
  list(
    conversationId: ConversationId,
    input: { before?: number; limit: number; kind?: FileRef["kind"]; origin?: FileRef["origin"] },
  ): ChannelFileRecord[];
  /** Ids of the files that carry the same content hash. */
  idsByHash(hash: string): string[];
  attachToMessage(id: string, messageId: string): boolean;
  touch(id: string, at: number): void;
  setAvailable(id: string, available: boolean): void;
  /** Marks every row that carries the content hash (the bytes are shared, so is their availability). */
  setAvailableByHash(hash: string, available: boolean): void;
  delete(id: string): boolean;
  /** Every indexed file, oldest first (the cleanup, the backup manifest and the restore check read them all). */
  all(): ChannelFileRecord[];
  /** Bytes counted once per content hash, and the number of distinct files; files whose bytes are gone do not count. */
  usage(): { bytes: number; files: number };
}

/** Everything the chat keeps in the assistant's database. */
export interface ChannelStores {
  readonly conversations: ConversationStateStore;
  readonly channelMessages: ChannelMessageStore;
  readonly channelEvents: ChannelEventStore;
  readonly channelFiles: ChannelFileStore;
}
