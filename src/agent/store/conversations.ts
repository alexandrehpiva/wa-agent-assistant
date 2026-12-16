/**
 * Conversations and the web channel's tables, in `agent.sqlite` (ADR 0006).
 *
 * `conversations` replaces the session fields of the single `agent_state` row with one row per channel. The `whatsapp`
 * row is born from that state, so nothing changes for the channel that exists today; `web` is created only when the
 * channel is switched on (`ensure`). `channel_messages`, `channel_events` and `channel_files` belong to the web channel.
 *
 * The repositories live here; the creation of the tables (`ensureConversationTables`, in `migrations.ts`) runs on every
 * open, outside the numbered list, so the previous version of the assistant still opens the database and ignores them.
 */
import { randomUUID } from "node:crypto";
import {
  CHAT_FLAGS,
  ChannelId,
  type ChatCard,
  type ChatFlag,
  type ChatMessage,
  type ChatPendingRef,
  type ChatReplyTo,
  type ChatRole,
  type ChatSearchResult,
  type ConversationId,
  type FileRef,
} from "@wa-agent/contracts";
import type { Clock } from "../../core/agent-ports.js";
import type {
  ChannelEventStore,
  ChannelFileRecord,
  ChannelFileStore,
  ChannelMessageStore,
  ConversationPatch,
  ConversationRecord,
  ConversationStateStore,
  InsertedMessage,
  JournalEntry,
  MessagePage,
  NewChannelMessage,
} from "../../core/channel-store.js";
import type { SqlDatabase, SqlInputValue, SqlRow } from "../../core/sql.js";
import { WaError } from "../../core/types.js";
import { rollbackQuietly } from "./migrations.js";

type Row = SqlRow;

function nullableNumber(value: unknown): number | null {
  return value == null ? null : Number(value);
}

function nullableText(value: unknown): string | null {
  return value == null ? null : String(value);
}

// ---- conversations -------------------------------------------------------------------------------

const CONVERSATION_COLUMNS: Record<keyof ConversationPatch, string> = {
  claudeSessionId: "claude_session_id",
  sessionStartedAt: "session_started_at",
  sessionTurns: "turns_in_session",
  sessionLastTotalCost: "session_last_total_cost",
  personaVersion: "persona_version",
  memoryHashSent: "memory_hash_sent",
  lastActivityAt: "last_activity_at",
  instructionsHash: "instructions_hash",
  tainted: "tainted",
  contextPercent: "context_percent",
  summaryText: "summary_text",
  summaryAt: "summary_at",
  summaryEdited: "summary_edited",
};

/** The fields of the `whatsapp` row that the previous version of the assistant reads from `agent_state`. */
const MIRRORED_TO_AGENT_STATE: Partial<Record<keyof ConversationPatch, string>> = {
  claudeSessionId: "claude_session_id",
  sessionStartedAt: "session_started_at",
  sessionTurns: "session_turns",
  sessionLastTotalCost: "session_last_total_cost",
  personaVersion: "persona_version",
  memoryHashSent: "memory_hash_sent",
};

function conversationSql(value: unknown): SqlInputValue {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  return value as SqlInputValue;
}

function conversationFromRow(r: Row): ConversationRecord {
  const id = String(r.id) as ConversationId;
  return {
    id,
    channel: String(r.channel) as ConversationRecord["channel"],
    claudeSessionId: nullableText(r.claude_session_id),
    sessionStartedAt: nullableNumber(r.session_started_at),
    sessionTurns: Number(r.turns_in_session),
    sessionLastTotalCost: Number(r.session_last_total_cost),
    personaVersion: Number(r.persona_version),
    memoryHashSent: nullableText(r.memory_hash_sent),
    lastActivityAt: nullableNumber(r.last_activity_at),
    instructionsHash: nullableText(r.instructions_hash),
    tainted: Number(r.tainted) === 1,
    contextPercent: nullableNumber(r.context_percent),
    summaryText: nullableText(r.summary_text),
    summaryAt: nullableNumber(r.summary_at),
    summaryEdited: Number(r.summary_edited) === 1,
  };
}

export function buildConversationStateStore(db: SqlDatabase, clock: Clock): ConversationStateStore {
  const read = (id: ConversationId): ConversationRecord | null => {
    const row = db.prepare("SELECT * FROM conversations WHERE id = ?").get(id);
    return row ? conversationFromRow(row) : null;
  };
  return {
    get: read,
    ensure: (id) => {
      db.prepare("INSERT OR IGNORE INTO conversations (id, channel) VALUES (?, ?)").run(id, id);
      const row = read(id);
      if (!row) throw new WaError("INTERNAL", `Conversation ${id} could not be created.`);
      return row;
    },
    patch: (id, patch) => {
      if (typeof patch.claudeSessionId === "string") {
        db.prepare("INSERT OR IGNORE INTO main_sessions (session_id, first_seen_at) VALUES (?, ?)").run(
          patch.claudeSessionId,
          clock.now(),
        );
      }
      const parts: string[] = [];
      const params: SqlInputValue[] = [];
      for (const key of Object.keys(patch) as (keyof ConversationPatch)[]) {
        const column = CONVERSATION_COLUMNS[key];
        if (!column) continue;
        parts.push(`${column} = ?`);
        params.push(conversationSql(patch[key]));
      }
      if (parts.length > 0)
        db.prepare(`UPDATE conversations SET ${parts.join(", ")} WHERE id = ?`).run(...params, id);
      if (id === ChannelId.WhatsApp) mirrorToAgentState(db, patch);
      const row = read(id);
      if (!row) throw new WaError("INTERNAL", `Conversation ${id} does not exist.`);
      return row;
    },
  };
}

/** Keeps `agent_state` equal to the `whatsapp` row, so rolling back to the previous version resumes the same session. */
function mirrorToAgentState(db: SqlDatabase, patch: ConversationPatch): void {
  const parts: string[] = [];
  const params: SqlInputValue[] = [];
  for (const key of Object.keys(patch) as (keyof ConversationPatch)[]) {
    const column = MIRRORED_TO_AGENT_STATE[key];
    if (!column) continue;
    parts.push(`${column} = ?`);
    params.push(conversationSql(patch[key]));
  }
  if (parts.length > 0) db.prepare(`UPDATE agent_state SET ${parts.join(", ")} WHERE id = 1`).run(...params);
}

// ---- messages -------------------------------------------------------------------------------------

function parseList<T>(text: unknown): T[] {
  try {
    const parsed: unknown = JSON.parse(String(text ?? "[]"));
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

/** The quotes of a row: the list column, or (rows written before it existed) the old single pair. */
function replyTosFromRow(r: Row): ChatReplyTo[] {
  if (r.reply_tos_json != null) {
    return parseList<ChatReplyTo>(r.reply_tos_json).filter(
      (quote) => typeof quote?.id === "string" && typeof quote.excerpt === "string",
    );
  }
  return r.reply_to_id == null ? [] : [{ id: String(r.reply_to_id), excerpt: String(r.reply_excerpt ?? "") }];
}

/** The flags of a row, in the order of `CHAT_FLAGS`; a value the list does not know (a newer version wrote it) is skipped. */
function flagsFromRow(r: Row): ChatFlag[] {
  const stored = new Set(parseList<unknown>(r.flags_json));
  return CHAT_FLAGS.filter((flag) => stored.has(flag));
}

/** The request of the daemon a message points at; a value that is not a `{ key, title }` pair reads as none. */
function ownerRequestFromRow(r: Row): { ownerRequest?: NonNullable<ChatMessage["ownerRequest"]> } {
  if (typeof r.owner_request_json !== "string") return {};
  try {
    const parsed: unknown = JSON.parse(r.owner_request_json);
    if (typeof parsed !== "object" || parsed === null) return {};
    const { key, title } = parsed as { key?: unknown; title?: unknown };
    return typeof key === "string" && typeof title === "string" ? { ownerRequest: { key, title } } : {};
  } catch {
    return {};
  }
}

function messageFromRow(r: Row): ChatMessage {
  const replyTos = replyTosFromRow(r);
  return {
    id: String(r.id),
    seq: Number(r.seq),
    role: String(r.role) as ChatRole,
    text: String(r.text),
    replyTo: replyTos[0] ?? null,
    replyTos,
    pinnedAt: nullableNumber(r.pinned_at),
    flags: flagsFromRow(r),
    subjectId: nullableText(r.subject_id),
    clientId: nullableText(r.client_id),
    turnId: nullableText(r.turn_id),
    cards: parseList<ChatCard>(r.cards_json),
    attachments: parseList<FileRef>(r.attachments_json),
    pendingRefs: parseList<ChatPendingRef>(r.pending_refs_json),
    ...(typeof r.attention_reason === "string" && r.attention_reason !== ""
      ? { attention: { reason: r.attention_reason } }
      : {}),
    ...ownerRequestFromRow(r),
    at: Number(r.at),
  };
}

const EXCERPT_CONTEXT = 60;

/**
 * Letters without accents and in lowercase, code point by code point, so a position in the folded text is the same
 * position in the original whenever the two have the same length. SQLite folds the case of ASCII letters only, which
 * would make "ação" miss "AÇÃO"; the search folds in code, and the owner's query stays data: it is compared as text,
 * never read as a pattern.
 */
function fold(text: string): string {
  let out = "";
  for (const char of text) out += char.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  return out;
}

function excerptAround(text: string, at: number, max: number): string {
  const start = Math.max(0, at - EXCERPT_CONTEXT);
  const slice = text.slice(start, start + max);
  return start > 0 ? `…${slice}`.slice(0, max) : slice;
}

/** Rows read per step while searching; the scan stops as soon as the limit is reached. */
const SEARCH_STEP = 500;

export function buildChannelMessageStore(db: SqlDatabase): ChannelMessageStore {
  const byId = (conversationId: ConversationId, id: string): ChatMessage | null => {
    const row = db
      .prepare("SELECT * FROM channel_messages WHERE conversation_id = ? AND id = ?")
      .get(conversationId, id);
    return row ? messageFromRow(row) : null;
  };
  const byClient = (conversationId: ConversationId, clientId: string): ChatMessage | null => {
    const row = db
      .prepare("SELECT * FROM channel_messages WHERE conversation_id = ? AND client_id = ?")
      .get(conversationId, clientId);
    return row ? messageFromRow(row) : null;
  };
  return {
    insert: (conversationId, input: NewChannelMessage): InsertedMessage => {
      db.exec("BEGIN IMMEDIATE");
      try {
        if (input.clientId !== null) {
          const earlier = byClient(conversationId, input.clientId);
          if (earlier) {
            db.exec("COMMIT");
            return { message: earlier, duplicate: true };
          }
        }
        const last = db
          .prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM channel_messages WHERE conversation_id = ?")
          .get(conversationId);
        const seq = Number(last?.seq ?? 0) + 1;
        const id = input.id ?? randomUUID();
        // `replyTo` alone (an older caller) is a list of one; the list wins when both are given.
        const replyTos = input.replyTos?.length ? input.replyTos : input.replyTo ? [input.replyTo] : [];
        db.prepare(
          `INSERT INTO channel_messages
             (id, conversation_id, seq, role, text, reply_to_id, reply_excerpt, reply_tos_json, pinned_at, subject_id,
              client_id, turn_id, cards_json, attachments_json, pending_refs_json, attention_reason, owner_request_json, at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          conversationId,
          seq,
          input.role,
          input.text,
          replyTos[0]?.id ?? null,
          replyTos[0]?.excerpt ?? null,
          JSON.stringify(replyTos),
          input.subjectId,
          input.clientId,
          input.turnId,
          JSON.stringify(input.cards),
          JSON.stringify(input.attachments),
          JSON.stringify(input.pendingRefs),
          input.attention?.reason ?? null,
          input.ownerRequest ? JSON.stringify(input.ownerRequest) : null,
          input.at,
        );
        db.exec("COMMIT");
        return {
          message: { ...input, replyTo: replyTos[0] ?? null, replyTos, id, seq, pinnedAt: null, flags: [] },
          duplicate: false,
        };
      } catch (error) {
        rollbackQuietly(db);
        throw error;
      }
    },
    get: byId,
    findByClientId: byClient,
    page: (conversationId, { beforeSeq, limit }): MessagePage => {
      const rows = db
        .prepare(
          `SELECT * FROM channel_messages WHERE conversation_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?`,
        )
        .all(conversationId, beforeSeq ?? Number.MAX_SAFE_INTEGER, limit + 1);
      const hasMore = rows.length > limit;
      const messages = rows.slice(0, limit).map(messageFromRow).reverse();
      return { messages, hasMore };
    },
    update: (conversationId, id, fields) => {
      const parts: string[] = [];
      const params: SqlInputValue[] = [];
      if (fields.text !== undefined) {
        parts.push("text = ?");
        params.push(fields.text);
      }
      if (fields.cards !== undefined) {
        parts.push("cards_json = ?");
        params.push(JSON.stringify(fields.cards));
      }
      if (fields.attachments !== undefined) {
        parts.push("attachments_json = ?");
        params.push(JSON.stringify(fields.attachments));
      }
      if (fields.pendingRefs !== undefined) {
        parts.push("pending_refs_json = ?");
        params.push(JSON.stringify(fields.pendingRefs));
      }
      if (parts.length === 0) return byId(conversationId, id) !== null;
      const result = db
        .prepare(`UPDATE channel_messages SET ${parts.join(", ")} WHERE conversation_id = ? AND id = ?`)
        .run(...params, conversationId, id);
      return Number(result.changes) === 1;
    },
    setPinned: (conversationId, id, at) =>
      Number(
        db
          .prepare("UPDATE channel_messages SET pinned_at = ? WHERE conversation_id = ? AND id = ?")
          .run(at, conversationId, id).changes,
      ) === 1,
    pinned: (conversationId) =>
      db
        .prepare(
          "SELECT * FROM channel_messages WHERE conversation_id = ? AND pinned_at IS NOT NULL ORDER BY pinned_at DESC",
        )
        .all(conversationId)
        .map(messageFromRow),
    setFlags: (conversationId, id, flags) =>
      Number(
        db
          .prepare("UPDATE channel_messages SET flags_json = ? WHERE conversation_id = ? AND id = ?")
          .run(JSON.stringify(CHAT_FLAGS.filter((flag) => flags.includes(flag))), conversationId, id).changes,
      ) === 1,
    flagged: (conversationId, flag, limit) =>
      db
        .prepare(
          `SELECT * FROM channel_messages
            WHERE conversation_id = ? AND EXISTS (SELECT 1 FROM json_each(flags_json) WHERE value = ?)
            ORDER BY seq DESC LIMIT ?`,
        )
        .all(conversationId, flag, limit)
        .map(messageFromRow),
    search: (conversationId, { query, limit }): ChatSearchResult[] => {
      const needle = fold(query).trim();
      if (needle === "") return [];
      const results: ChatSearchResult[] = [];
      let before = Number.MAX_SAFE_INTEGER;
      // Newest first, in steps, over the whole conversation: a rotation does not hide anything from the search.
      while (results.length < limit) {
        const rows = db
          .prepare(
            "SELECT id, seq, role, text, at FROM channel_messages WHERE conversation_id = ? AND seq < ? AND text != '' ORDER BY seq DESC LIMIT ?",
          )
          .all(conversationId, before, SEARCH_STEP);
        if (rows.length === 0) break;
        for (const row of rows) {
          const text = String(row.text);
          const folded = fold(text);
          const at = folded.indexOf(needle);
          if (at < 0) continue;
          results.push({
            messageId: String(row.id),
            seq: Number(row.seq),
            at: Number(row.at),
            role: String(row.role) as ChatRole,
            excerpt: excerptAround(text, folded.length === text.length ? at : 0, 300),
          });
          if (results.length >= limit) break;
        }
        before = Number(rows.at(-1)?.seq);
      }
      return results;
    },
  };
}

// ---- journal --------------------------------------------------------------------------------------

function entryFromRow(r: Row): JournalEntry {
  let payload: unknown = null;
  try {
    payload = JSON.parse(String(r.payload_json));
  } catch {
    payload = null;
  }
  return {
    conversationId: String(r.conversation_id) as ConversationId,
    seq: Number(r.seq),
    type: String(r.type),
    payload,
    at: Number(r.at),
  };
}

export function buildChannelEventStore(db: SqlDatabase): ChannelEventStore {
  const lastSeq = (conversationId: ConversationId): number =>
    Number(
      db
        .prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM channel_events WHERE conversation_id = ?")
        .get(conversationId)?.seq ?? 0,
    );
  return {
    append: (conversationId, event) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const seq = lastSeq(conversationId) + 1;
        db.prepare(
          "INSERT INTO channel_events (conversation_id, seq, type, payload_json, at) VALUES (?, ?, ?, ?, ?)",
        ).run(conversationId, seq, event.type, JSON.stringify(event.payload ?? null), event.at);
        db.exec("COMMIT");
        return { conversationId, seq, type: event.type, payload: event.payload ?? null, at: event.at };
      } catch (error) {
        rollbackQuietly(db);
        throw error;
      }
    },
    after: (conversationId, afterSeq, limit = 1000) =>
      db
        .prepare("SELECT * FROM channel_events WHERE conversation_id = ? AND seq > ? ORDER BY seq LIMIT ?")
        .all(conversationId, afterSeq, limit)
        .map(entryFromRow),
    lastSeq,
    prune: (olderThanMs) =>
      Number(
        db
          .prepare(
            `DELETE FROM channel_events WHERE at < ?
               AND seq < (SELECT MAX(newest.seq) FROM channel_events AS newest
                          WHERE newest.conversation_id = channel_events.conversation_id)`,
          )
          .run(olderThanMs).changes,
      ),
  };
}

// ---- files ----------------------------------------------------------------------------------------

function fileFromRow(r: Row): ChannelFileRecord {
  return {
    id: String(r.id),
    hash: nullableText(r.sha256),
    name: String(r.name),
    mime: String(r.mime),
    size: Number(r.size),
    kind: String(r.kind) as FileRef["kind"],
    origin: String(r.origin) as FileRef["origin"],
    available: Number(r.available) === 1,
    ...(Number(r.recorded) === 1 ? { recorded: true } : {}),
    conversationId: String(r.conversation_id) as ConversationId,
    messageId: nullableText(r.message_id),
    createdAt: Number(r.created_at),
    lastUsedAt: Number(r.last_used_at),
  };
}

export function buildChannelFileStore(db: SqlDatabase): ChannelFileStore {
  return {
    insert: (record) => {
      db.prepare(
        `INSERT INTO channel_files
           (id, sha256, name, mime, size, kind, origin, conversation_id, message_id, created_at, last_used_at, available, recorded)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        record.id,
        record.hash,
        record.name,
        record.mime,
        record.size,
        record.kind,
        record.origin,
        record.conversationId,
        record.messageId,
        record.createdAt,
        record.lastUsedAt,
        record.available ? 1 : 0,
        record.recorded === true ? 1 : 0,
      );
    },
    get: (id) => {
      const row = db.prepare("SELECT * FROM channel_files WHERE id = ?").get(id);
      return row ? fileFromRow(row) : null;
    },
    list: (conversationId, { before, limit, kind, origin }) => {
      const where = ["conversation_id = ?", "created_at < ?"];
      const params: SqlInputValue[] = [conversationId, before ?? Number.MAX_SAFE_INTEGER];
      if (kind !== undefined) {
        where.push("kind = ?");
        params.push(kind);
      }
      if (origin !== undefined) {
        where.push("origin = ?");
        params.push(origin);
      }
      return db
        .prepare(
          `SELECT * FROM channel_files WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id LIMIT ?`,
        )
        .all(...params, limit)
        .map(fileFromRow);
    },
    idsByHash: (hash) =>
      db
        .prepare("SELECT id FROM channel_files WHERE sha256 = ? ORDER BY created_at")
        .all(hash)
        .map((row) => String(row.id)),
    attachToMessage: (id, messageId) =>
      Number(
        db.prepare("UPDATE channel_files SET message_id = ? WHERE id = ?").run(messageId, id).changes,
      ) === 1,
    touch: (id, at) => {
      db.prepare("UPDATE channel_files SET last_used_at = MAX(last_used_at, ?) WHERE id = ?").run(at, id);
    },
    setAvailable: (id, available) => {
      db.prepare("UPDATE channel_files SET available = ? WHERE id = ?").run(available ? 1 : 0, id);
    },
    setAvailableByHash: (hash, available) => {
      db.prepare("UPDATE channel_files SET available = ? WHERE sha256 = ?").run(available ? 1 : 0, hash);
    },
    delete: (id) => Number(db.prepare("DELETE FROM channel_files WHERE id = ?").run(id).changes) === 1,
    all: () => db.prepare("SELECT * FROM channel_files ORDER BY created_at, id").all().map(fileFromRow),
    usage: () => {
      const row = db
        .prepare(
          `SELECT COALESCE(SUM(size), 0) AS bytes, COUNT(*) AS files FROM
             (SELECT MAX(size) AS size FROM channel_files WHERE sha256 IS NOT NULL AND available = 1 GROUP BY sha256)`,
        )
        .get();
      return { bytes: Number(row?.bytes ?? 0), files: Number(row?.files ?? 0) };
    },
  };
}
