/**
 * `SqliteStore`: implementation of `Store` on top of `node:sqlite` (SqlDatabase).
 * All SQL is parameterized; the only dynamic fragments are lists of conditions/columns
 * built from internal constants (never from user input).
 */

import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { type DbKeyProvider, DbPurpose } from "../core/db-key.js";
import type {
  EphemeralSecretLedger,
  EphemeralSecretRow,
  EphemeralSecretState,
  NewEphemeralSecret,
} from "../core/ephemeral-secret.js";
import {
  brazilPhoneVariants,
  isJid,
  jidKind,
  looksLikePhone,
  phoneDigits,
  stripDevice,
  USER_SERVER,
} from "../core/jid.js";
import type { SqlDatabase, SqlInputValue, SqlStatement } from "../core/sql.js";
import type { ChatQuery, MessageQuery, Store } from "../core/store.js";
import { normalizeSearchText } from "../core/text.js";
import type {
  Alias,
  AuditEntry,
  Chat,
  Contact,
  Draft,
  GroupInfo,
  GroupParticipant,
  MediaInfo,
  Message,
} from "../core/types.js";
import { openDatabase } from "./db-driver.js";
import { rollbackQuietly, runMigrations } from "./migrations.js";

/** Audit action prefixes that count as a "send" in `countSends`. */
export const SEND_ACTION_PREFIXES = ["send", "forward"] as const;

type Row = Record<string, unknown>;

export { normalizeSearchText };

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function likeContains(text: string): string {
  return `%${escapeLike(normalizeSearchText(text))}%`;
}

function clampLimit(limit: number): number {
  if (!Number.isFinite(limit)) return 0;
  return Math.max(0, Math.floor(limit));
}

/**
 * Turns free input into a safe FTS5 query: each token becomes a quoted phrase with a
 * prefix (`"tok"*`), joined by implicit AND. Operators (OR, NEAR, *, quotes) become plain text.
 */
export function buildFtsQuery(input: string): string | null {
  const tokens = input
    .split(/\s+/)
    .filter((t) => /[\p{L}\p{N}]/u.test(t))
    .map((t) => `"${t.replace(/"/g, '""')}"*`);
  return tokens.length === 0 ? null : tokens.join(" ");
}

/** Normalizes a user JID coming from alternative formats (`@c.us`, device suffix). */
function canonicalJid(jid: string): string {
  const stripped = stripDevice(jid.trim());
  return stripped.endsWith("@c.us") ? `${stripped.slice(0, -"@c.us".length)}@${USER_SERVER}` : stripped;
}

/**
 * Sender display name, resolved at read time (old rows without `sender_name` get a name too):
 * saved name > verified name > pushName stored on the message > contact pushName. Own messages have none.
 */
const SENDER_NAME_SQL = `CASE WHEN m.from_me = 1 THEN m.sender_name
  ELSE COALESCE(sc.name, sc.verified_name, m.sender_name, sc.push_name) END`;

const MESSAGE_SELECT = `
SELECT m.*, ${SENDER_NAME_SQL} AS display_sender_name,
  (SELECT json_group_object(emoji, n) FROM (
     SELECT emoji, COUNT(*) AS n FROM reactions r
     WHERE r.chat_jid = m.chat_jid AND r.message_id = m.id GROUP BY emoji)) AS reactions_json
FROM messages m
LEFT JOIN contacts sc ON sc.jid = m.sender_jid`;

/** Phone (the part before `@`) of the chat JID, to match contacts registered under another JID. */
const CHAT_PHONE_SQL = "substr(c.jid, 1, instr(c.jid, '@') - 1)";

/** Subquery for the most recent alias of a JID (`column` = `alias` or `alias_norm`). */
function aliasOf(jidExpr: string, column: "alias" | "alias_norm"): string {
  return `(SELECT a.${column} FROM aliases a WHERE a.jid = ${jidExpr} ORDER BY a.created_at DESC, a.alias_norm LIMIT 1)`;
}

/**
 * Chat display name, resolved at read time (no migration): chat name > group subject >
 * contact (saved name > verified > pushName), matched by JID or by phone > the owner's alias.
 * The alias is also returned separately in `alias_name` (the trusted `alias` field).
 */
const CHAT_SELECT = `
SELECT c.*, COALESCE(c.name, g.subject, (
  SELECT COALESCE(k.name, k.verified_name, k.push_name) FROM contacts k
  WHERE (k.jid = c.jid OR (c.kind = 'user' AND k.phone = ${CHAT_PHONE_SQL}))
    AND COALESCE(k.name, k.verified_name, k.push_name) IS NOT NULL
  ORDER BY k.jid = c.jid DESC LIMIT 1), ${aliasOf("c.jid", "alias")}) AS display_name,
  ${aliasOf("c.jid", "alias")} AS alias_name
FROM chats c
LEFT JOIN groups g ON g.jid = c.jid`;

const PATCH_COLUMNS = {
  text: "text",
  edited: "edited",
  deleted: "deleted",
  starred: "starred",
} as const;

const UPSERT_MESSAGE_SQL = `
INSERT INTO messages (chat_jid, id, sender_jid, sender_name, from_me, timestamp, kind, text,
                      quoted_message_id, media_json, starred, edited, deleted, is_history, forwarded)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (chat_jid, id) DO UPDATE SET
  sender_jid = COALESCE(excluded.sender_jid, sender_jid),
  sender_name = COALESCE(excluded.sender_name, sender_name),
  from_me = excluded.from_me,
  timestamp = excluded.timestamp,
  kind = excluded.kind,
  text = CASE WHEN edited = 1 OR deleted = 1 THEN text ELSE COALESCE(excluded.text, text) END,
  quoted_message_id = COALESCE(excluded.quoted_message_id, quoted_message_id),
  media_json = CASE
    WHEN excluded.media_json IS NULL THEN media_json
    WHEN media_json IS NULL THEN excluded.media_json
    ELSE json_set(excluded.media_json, '$.localPath',
      COALESCE(json_extract(excluded.media_json, '$.localPath'), json_extract(media_json, '$.localPath')))
  END,
  starred = MAX(starred, excluded.starred),
  edited = MAX(edited, excluded.edited),
  deleted = MAX(deleted, excluded.deleted),
  forwarded = MAX(forwarded, excluded.forwarded)
WHERE messages.from_me = excluded.from_me
  AND (excluded.sender_jid IS NULL OR messages.sender_jid IS NULL OR messages.sender_jid = excluded.sender_jid)
RETURNING seq`;

export type SecretScrubState = "pending" | "revoked" | "failed";

/** Row of `secret_scrubs`: ids and state, never text. */
export interface SecretScrubRow {
  chatJid: string;
  messageId: string;
  receivedAt: number;
  state: SecretScrubState;
  attempts: number;
  nextAttemptAt: number | null;
}

function toSecretScrubRow(row: Row): SecretScrubRow {
  return {
    chatJid: String(row.chat_jid),
    messageId: String(row.message_id),
    receivedAt: Number(row.received_at),
    state: String(row.state) as SecretScrubState,
    attempts: Number(row.attempts),
    nextAttemptAt: row.next_attempt_at === null ? null : Number(row.next_attempt_at),
  };
}

function toEphemeralSecretRow(row: Row): EphemeralSecretRow {
  return {
    chatJid: String(row.chat_jid),
    messageId: String(row.message_id),
    sessionId: row.session_id === null ? null : String(row.session_id),
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
    state: String(row.state) as EphemeralSecretState,
    attempts: Number(row.attempts),
    nextAttemptAt: row.next_attempt_at === null ? null : Number(row.next_attempt_at),
    ownerNotified: Number(row.owner_notified) === 1,
  };
}

const EPHEMERAL_SECRET_COLUMNS =
  "chat_jid, message_id, session_id, created_at, expires_at, state, attempts, next_attempt_at, owner_notified";

/** Same rule as the preview the service writes (80 characters; `[type]` when there is no text). */
function previewOf(text: string | null, kind: string): string {
  const value = text ?? `[${kind}]`;
  return value.length <= 80 ? value : `${value.slice(0, 79)}…`;
}

/** Default retention window, in days, for the engine's raw originals (`raw_messages`). */
export const RAW_RETENTION_DAYS = 30;
const DAY_MS = 86_400_000;

export interface SqliteStoreOptions {
  /** Retention days for the engine's raw originals. Default `RAW_RETENTION_DAYS`. */
  rawRetentionDays?: number;
  /** Injectable clock (tests). */
  now?: () => number;
  /**
   * Called when a write is ignored because another sender (or a different `fromMe`) reused the id of an
   * already stored message. The caller decides how to record it (no text and no full phone number).
   */
  onIdConflict?: (event: { kind: "message" | "raw"; chatJid: string; id: string }) => void;
  /** Database key. Default: the provider registered by the `wa` binary (Keychain); tests: no key. */
  keyProvider?: DbKeyProvider;
}

export class SqliteStore implements Store, EphemeralSecretLedger {
  private readonly db: SqlDatabase;
  private readonly statements = new Map<string, SqlStatement>();
  private readonly dbPath: string;
  private readonly rawRetentionMs: number;
  private readonly now: () => number;
  private readonly onIdConflict: NonNullable<SqliteStoreOptions["onIdConflict"]>;

  constructor(dbPath: string | ":memory:", options: SqliteStoreOptions = {}) {
    this.dbPath = dbPath;
    this.rawRetentionMs = (options.rawRetentionDays ?? RAW_RETENTION_DAYS) * DAY_MS;
    this.now = options.now ?? Date.now;
    this.onIdConflict = options.onIdConflict ?? (() => undefined);
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
      // Create the file already with 0600 (no window with wide permissions).
      closeSync(openSync(dbPath, "a", 0o600));
      chmodSync(dbPath, 0o600);
    }
    this.db = openDatabase(dbPath, {
      purpose: DbPurpose.Messages,
      ...(options.keyProvider ? { keyProvider: options.keyProvider } : {}),
    });
    try {
      this.db.exec("PRAGMA journal_mode = WAL");
      this.db.exec("PRAGMA foreign_keys = ON");
      this.db.exec("PRAGMA synchronous = NORMAL");
      this.db.exec("PRAGMA busy_timeout = 5000");
      runMigrations(this.db);
      this.pruneRaw(this.now());
      this.restrictSidecarFiles();
    } catch (error) {
      // Construction failed: close the handle so the descriptor does not leak and the file lock is not kept.
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.statements.clear();
    this.db.close();
  }

  // --- infrastructure --------------------------------------------------------

  private restrictSidecarFiles(): void {
    if (this.dbPath === ":memory:") return;
    for (const suffix of ["-wal", "-shm"]) {
      const file = `${this.dbPath}${suffix}`;
      if (existsSync(file)) chmodSync(file, 0o600);
    }
  }

  private stmt(sql: string): SqlStatement {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  private all(sql: string, ...params: SqlInputValue[]): Row[] {
    return this.stmt(sql).all(...params) as Row[];
  }

  private get(sql: string, ...params: SqlInputValue[]): Row | null {
    return (this.stmt(sql).get(...params) as Row | undefined) ?? null;
  }

  private run(sql: string, ...params: SqlInputValue[]): void {
    this.stmt(sql).run(...params);
  }

  private transaction<T>(fn: () => T): T {
    if (this.db.isTransaction) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      rollbackQuietly(this.db);
      throw error;
    }
  }

  // --- chats -----------------------------------------------------------------

  upsertChats(chats: (Partial<Chat> & { jid: string })[]): void {
    const sql = `
      INSERT INTO chats (jid, kind, name, name_norm, unread_count, last_message_at,
                         last_message_preview, archived, pinned, muted_until)
      VALUES (:jid, :kind, :name, :nameNorm, :unread, :lastAt, :preview, :archived, :pinned, :muted)
      ON CONFLICT (jid) DO UPDATE SET
        kind = CASE WHEN :hasKind THEN :kind ELSE kind END,
        name = CASE WHEN :hasName THEN :name ELSE name END,
        name_norm = CASE WHEN :hasName THEN :nameNorm ELSE name_norm END,
        unread_count = CASE WHEN :hasUnread THEN :unread ELSE unread_count END,
        last_message_at = CASE WHEN :hasLastAt THEN :lastAt ELSE last_message_at END,
        last_message_preview = CASE WHEN :hasPreview THEN :preview ELSE last_message_preview END,
        archived = CASE WHEN :hasArchived THEN :archived ELSE archived END,
        pinned = CASE WHEN :hasPinned THEN :pinned ELSE pinned END,
        muted_until = CASE WHEN :hasMuted THEN :muted ELSE muted_until END`;
    const statement = this.stmt(sql);
    this.transaction(() => {
      for (const chat of chats) {
        const jid = canonicalJid(chat.jid);
        statement.run({
          jid,
          kind: chat.kind ?? jidKind(jid),
          name: chat.name ?? null,
          nameNorm: chat.name ? normalizeSearchText(chat.name) : null,
          unread: chat.unreadCount ?? 0,
          lastAt: chat.lastMessageAt ?? null,
          preview: chat.lastMessagePreview ?? null,
          archived: chat.archived ? 1 : 0,
          pinned: chat.pinned ? 1 : 0,
          muted: chat.mutedUntil ?? null,
          hasKind: chat.kind !== undefined ? 1 : 0,
          hasName: chat.name !== undefined ? 1 : 0,
          hasUnread: chat.unreadCount !== undefined ? 1 : 0,
          hasLastAt: chat.lastMessageAt !== undefined ? 1 : 0,
          hasPreview: chat.lastMessagePreview !== undefined ? 1 : 0,
          hasArchived: chat.archived !== undefined ? 1 : 0,
          hasPinned: chat.pinned !== undefined ? 1 : 0,
          hasMuted: chat.mutedUntil !== undefined ? 1 : 0,
        });
      }
    });
  }

  getChat(jid: string): Chat | null {
    const row = this.get(`${CHAT_SELECT} WHERE c.jid = ?`, canonicalJid(jid));
    return row ? rowToChat(row) : null;
  }

  queryChats(q: ChatQuery): Chat[] {
    const where: string[] = [];
    const params: SqlInputValue[] = [];
    if (q.unreadOnly) where.push("c.unread_count > 0");
    if (q.kind === "user") where.push("c.kind IN ('user', 'lid')");
    if (q.kind === "group") where.push("c.kind = 'group'");
    if (q.beforeLastMessageAt !== undefined) {
      if (q.afterJid !== undefined) {
        where.push("(c.last_message_at < ? OR (c.last_message_at = ? AND c.jid > ?))");
        params.push(q.beforeLastMessageAt, q.beforeLastMessageAt, q.afterJid);
      } else {
        where.push("c.last_message_at < ?");
        params.push(q.beforeLastMessageAt);
      }
    }
    if (q.nameLike?.trim()) {
      const pattern = likeContains(q.nameLike);
      where.push(
        `(c.name_norm LIKE ? ESCAPE '\\' OR g.subject_norm LIKE ? ESCAPE '\\' OR EXISTS (
          SELECT 1 FROM contacts ct
          WHERE (ct.jid = c.jid OR (c.kind = 'user' AND ct.phone = ${CHAT_PHONE_SQL}))
            AND (ct.name_norm LIKE ? ESCAPE '\\' OR ct.push_norm LIKE ? ESCAPE '\\'
              OR ct.verified_norm LIKE ? ESCAPE '\\'))
          OR EXISTS (SELECT 1 FROM aliases al WHERE al.jid = c.jid AND al.alias_norm LIKE ? ESCAPE '\\'))`,
      );
      params.push(pattern, pattern, pattern, pattern, pattern, pattern);
    }
    const sql = `${CHAT_SELECT}
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY c.last_message_at IS NULL, c.last_message_at DESC, c.jid
      LIMIT ?`;
    return this.all(sql, ...params, clampLimit(q.limit)).map(rowToChat);
  }

  // --- contacts --------------------------------------------------------------

  upsertContacts(contacts: Contact[]): void {
    const statement = this.stmt(`
      INSERT INTO contacts (jid, phone, name, name_norm, push_name, push_norm, is_business,
                            verified_name, verified_norm)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (jid) DO UPDATE SET
        phone = COALESCE(excluded.phone, phone),
        name = COALESCE(excluded.name, name),
        name_norm = COALESCE(excluded.name_norm, name_norm),
        push_name = COALESCE(excluded.push_name, push_name),
        push_norm = COALESCE(excluded.push_norm, push_norm),
        verified_name = COALESCE(excluded.verified_name, verified_name),
        verified_norm = COALESCE(excluded.verified_norm, verified_norm),
        is_business = MAX(is_business, excluded.is_business)`);
    this.transaction(() => {
      for (const c of contacts) {
        statement.run(
          canonicalJid(c.jid),
          c.phone ? phoneDigits(c.phone) : null,
          c.name,
          c.name ? normalizeSearchText(c.name) : null,
          c.pushName,
          c.pushName ? normalizeSearchText(c.pushName) : null,
          c.isBusiness ? 1 : 0,
          c.verifiedName ?? null,
          c.verifiedName ? normalizeSearchText(c.verifiedName) : null,
        );
      }
    });
  }

  getContact(jid: string): Contact | null {
    const row = this.get(
      `SELECT k.*, ${aliasOf("k.jid", "alias")} AS alias_name FROM contacts k WHERE k.jid = ?`,
      canonicalJid(jid),
    );
    return row ? rowToContact(row) : null;
  }

  searchContacts(query: string, limit: number): Contact[] {
    const norm = normalizeSearchText(query);
    if (!norm) return [];
    const pattern = likeContains(query);
    const digits = phoneDigits(query);
    const rows = this.all(
      `SELECT k.*, ${aliasOf("k.jid", "alias")} AS alias_name, ${aliasOf("k.jid", "alias_norm")} AS alias_norm
       FROM contacts k WHERE k.name_norm LIKE ? ESCAPE '\\' OR k.push_norm LIKE ? ESCAPE '\\'
         OR k.verified_norm LIKE ? ESCAPE '\\'
         OR k.jid LIKE ? ESCAPE '\\' OR (? != '' AND k.phone LIKE ? ESCAPE '\\')
         OR EXISTS (SELECT 1 FROM aliases al WHERE al.jid = k.jid AND al.alias_norm LIKE ? ESCAPE '\\')`,
      pattern,
      pattern,
      pattern,
      pattern,
      digits,
      `%${escapeLike(digits)}%`,
      pattern,
    );
    return rows
      .map((row) => ({
        row,
        score: Math.max(
          nameScore(norm, row.alias_norm),
          nameScore(norm, row.name_norm),
          nameScore(norm, row.verified_norm),
          nameScore(norm, row.push_norm),
        ),
      }))
      .sort((a, b) => b.score - a.score || compareNames(a.row, b.row))
      .slice(0, clampLimit(limit))
      .map((x) => rowToContact(x.row));
  }

  findChatCandidates(text: string, limit: number, options: { aliases?: boolean } = {}): Chat[] {
    const max = clampLimit(limit);
    const input = text.trim();
    if (!input || max === 0) return [];

    if (isJid(input)) {
      const chat = this.getChat(input);
      if (chat) return [chat];
    }

    if (looksLikePhone(input)) {
      const byPhone = this.chatsByPhone(phoneDigits(input));
      if (byPhone.length > 0) return byPhone.slice(0, max);
    }

    const norm = normalizeSearchText(input);
    if (!norm) return [];
    const pattern = likeContains(input);
    const rows = this.all(
      `SELECT d.*, d.name_norm AS chat_norm, ct.name_norm AS contact_norm, ct.push_norm AS push_norm,
              ct.verified_norm AS verified_norm, g.subject_norm AS group_norm
       FROM (${CHAT_SELECT}) d
       JOIN chats c ON c.jid = d.jid
       LEFT JOIN contacts ct ON ct.jid = c.jid OR (c.kind = 'user' AND ct.phone = ${CHAT_PHONE_SQL})
       LEFT JOIN groups g ON g.jid = c.jid
       WHERE c.name_norm LIKE ? ESCAPE '\\' OR ct.name_norm LIKE ? ESCAPE '\\'
          OR ct.push_norm LIKE ? ESCAPE '\\' OR ct.verified_norm LIKE ? ESCAPE '\\'
          OR g.subject_norm LIKE ? ESCAPE '\\'`,
      pattern,
      pattern,
      pattern,
      pattern,
      pattern,
    );
    const best = new Map<string, { chat: Chat; score: number }>();
    for (const row of rows) {
      const score = Math.max(
        nameScore(norm, row.chat_norm),
        nameScore(norm, row.contact_norm),
        nameScore(norm, row.push_norm),
        nameScore(norm, row.verified_norm),
        nameScore(norm, row.group_norm),
      );
      const chat = rowToChat(row);
      const previous = best.get(chat.jid);
      if (!previous || previous.score < score) best.set(chat.jid, { chat, score });
    }
    // Known contacts that have no conversation yet: a synthetic candidate so the owner can write to them.
    const contactRows = this.all(
      `SELECT k.* FROM contacts k
       WHERE (k.name_norm LIKE ? ESCAPE '\\' OR k.push_norm LIKE ? ESCAPE '\\'
              OR k.verified_norm LIKE ? ESCAPE '\\')
         AND NOT EXISTS (SELECT 1 FROM chats c WHERE c.jid = k.jid
              OR (k.phone IS NOT NULL AND c.jid = k.phone || '@${USER_SERVER}'))`,
      pattern,
      pattern,
      pattern,
    );
    for (const row of contactRows) {
      const contact = rowToContact(row);
      const score = Math.max(
        nameScore(norm, row.name_norm),
        nameScore(norm, row.verified_norm),
        nameScore(norm, row.push_norm),
      );
      best.set(contact.jid, { chat: syntheticChat(contact), score });
    }
    // The owner's aliases: they become candidates even without a known conversation or contact.
    const aliasRows =
      options.aliases === false
        ? []
        : this.all("SELECT alias, alias_norm, jid FROM aliases WHERE alias_norm LIKE ? ESCAPE '\\'", pattern);
    for (const row of aliasRows) {
      const alias = String(row.alias);
      const previous = best.get(String(row.jid));
      const base = previous?.chat ?? this.getChat(String(row.jid)) ?? this.aliasOnlyChat(String(row.jid));
      const score = Math.max(previous?.score ?? 0, nameScore(norm, row.alias_norm));
      best.set(base.jid, { chat: { ...base, name: base.name ?? alias, alias }, score });
    }
    return [...best.values()]
      .sort(
        (a, b) =>
          b.score - a.score ||
          (b.chat.lastMessageAt ?? -1) - (a.chat.lastMessageAt ?? -1) ||
          a.chat.jid.localeCompare(b.chat.jid),
      )
      .slice(0, max)
      .map((x) => x.chat);
  }

  /** Synthetic chat for a JID that only has an alias (no conversation); uses the contact if one exists. */
  private aliasOnlyChat(jid: string): Chat {
    const known = this.getContact(jid);
    return syntheticChat(known ?? { jid, phone: null, name: null, pushName: null, isBusiness: false });
  }

  /** Chats whose phone matches the digits, including 9th-digit variants and an omitted country code 55. */
  private chatsByPhone(digits: string): Chat[] {
    const seeds = [digits];
    if (!digits.startsWith("55") && (digits.length === 10 || digits.length === 11)) seeds.push(`55${digits}`);
    const variants = [...new Set(seeds.flatMap((d) => brazilPhoneVariants(d)))];
    const found: Chat[] = [];
    const seen = new Set<string>();
    const push = (chat: Chat | null) => {
      if (chat && !seen.has(chat.jid)) {
        seen.add(chat.jid);
        found.push(chat);
      }
    };
    for (const variant of variants) push(this.getChat(`${variant}@${USER_SERVER}`));
    for (const variant of variants) {
      for (const row of this.all("SELECT jid FROM contacts WHERE phone = ? ORDER BY jid", variant)) {
        push(this.getChat(String(row.jid)));
      }
    }
    return found;
  }

  // --- aliases --------------------------------------------------------------

  setAlias(alias: string, jid: string, createdAt: number): void {
    this.run(
      `INSERT INTO aliases (alias_norm, alias, jid, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (alias_norm) DO UPDATE SET alias = excluded.alias, jid = excluded.jid,
         created_at = excluded.created_at`,
      normalizeSearchText(alias),
      alias.trim(),
      canonicalJid(jid),
      createdAt,
    );
  }

  removeAlias(alias: string): boolean {
    const result = this.stmt("DELETE FROM aliases WHERE alias_norm = ?").run(normalizeSearchText(alias));
    return Number(result.changes) > 0;
  }

  listAliases(): Alias[] {
    return this.all("SELECT alias, jid, created_at FROM aliases ORDER BY alias_norm").map(rowToAlias);
  }

  resolveAlias(text: string): Alias | null {
    const row = this.get(
      "SELECT alias, jid, created_at FROM aliases WHERE alias_norm = ?",
      normalizeSearchText(text),
    );
    return row ? rowToAlias(row) : null;
  }

  // --- groups ----------------------------------------------------------------

  upsertGroups(groups: GroupInfo[]): void {
    const statement = this.stmt(`
      INSERT INTO groups (jid, subject, subject_norm, description, owner_jid, created_at, announce,
                          is_restricted, participants_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (jid) DO UPDATE SET
        subject = excluded.subject, subject_norm = excluded.subject_norm,
        description = excluded.description, owner_jid = excluded.owner_jid,
        created_at = COALESCE(excluded.created_at, created_at),
        announce = excluded.announce, is_restricted = excluded.is_restricted,
        participants_json = excluded.participants_json`);
    this.transaction(() => {
      for (const g of groups) {
        statement.run(
          canonicalJid(g.jid),
          g.subject,
          normalizeSearchText(g.subject),
          g.description,
          g.ownerJid,
          g.createdAt,
          g.announce ? 1 : 0,
          g.restrict ? 1 : 0,
          JSON.stringify(g.participants),
        );
      }
    });
  }

  getGroup(jid: string): GroupInfo | null {
    const row = this.get("SELECT * FROM groups WHERE jid = ?", canonicalJid(jid));
    return row ? rowToGroup(row) : null;
  }

  listGroups(query: string | undefined, limit: number): GroupInfo[] {
    const rows = query?.trim()
      ? this.all(
          "SELECT * FROM groups WHERE subject_norm LIKE ? ESCAPE '\\' ORDER BY subject_norm, jid LIMIT ?",
          likeContains(query),
          clampLimit(limit),
        )
      : this.all("SELECT * FROM groups ORDER BY subject_norm, jid LIMIT ?", clampLimit(limit));
    return rows.map(rowToGroup);
  }

  // --- messages -------------------------------------------------------------

  upsertMessages(messages: Omit<Message, "seq">[], opts: { history?: boolean } = {}): Message[] {
    const statement = this.stmt(UPSERT_MESSAGE_SQL);
    return this.transaction(() => {
      const seqs: number[] = [];
      for (const m of messages) {
        const chatJid = canonicalJid(m.chatJid);
        const row = statement.get(
          chatJid,
          m.id,
          m.senderJid ? canonicalJid(m.senderJid) : null,
          m.senderName,
          m.fromMe ? 1 : 0,
          m.timestamp,
          m.kind,
          m.text,
          m.quotedMessageId,
          m.media ? JSON.stringify(m.media) : null,
          m.starred ? 1 : 0,
          m.edited ? 1 : 0,
          m.deleted ? 1 : 0,
          opts.history ? 1 : 0,
          m.forwarded ? 1 : 0,
        ) as { seq: number } | undefined;
        if (row) seqs.push(row.seq);
        else this.onIdConflict({ kind: "message", chatJid, id: m.id });
      }
      return seqs.map((seq) => {
        const row = this.get(`${MESSAGE_SELECT} WHERE m.seq = ?`, seq);
        return rowToMessage(row as Row);
      });
    });
  }

  getMessage(chatJid: string, id: string): Message | null {
    const row = this.get(`${MESSAGE_SELECT} WHERE m.chat_jid = ? AND m.id = ?`, canonicalJid(chatJid), id);
    return row ? rowToMessage(row) : null;
  }

  queryMessages(q: MessageQuery): Message[] {
    const where: string[] = [];
    const params: SqlInputValue[] = [];
    if (q.chatJid !== undefined) {
      where.push("m.chat_jid = ?");
      params.push(canonicalJid(q.chatJid));
    }
    if (q.before !== undefined) {
      if (q.beforeSeq !== undefined) {
        where.push("(m.timestamp < ? OR (m.timestamp = ? AND m.seq < ?))");
        params.push(q.before, q.before, q.beforeSeq);
      } else {
        where.push("m.timestamp < ?");
        params.push(q.before);
      }
    }
    if (q.after !== undefined) {
      where.push("m.timestamp > ?");
      params.push(q.after);
    }
    if (q.fromMe !== undefined) {
      where.push("m.from_me = ?");
      params.push(q.fromMe ? 1 : 0);
    }
    if (q.kind !== undefined) {
      where.push("m.kind = ?");
      params.push(q.kind);
    }
    if (q.sinceSeq !== undefined) {
      where.push("m.seq > ?");
      params.push(q.sinceSeq);
    }
    if (q.excludeHistory) where.push("m.is_history = 0");
    const dir = q.order === "asc" ? "ASC" : "DESC";
    const orderBy = q.sinceSeq !== undefined ? `m.seq ${dir}` : `m.timestamp ${dir}, m.seq ${dir}`;
    const sql = `${MESSAGE_SELECT} ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY ${orderBy} LIMIT ?`;
    return this.all(sql, ...params, clampLimit(q.limit)).map(rowToMessage);
  }

  messageContext(chatJid: string, id: string, before: number, after: number): Message[] {
    const jid = canonicalJid(chatJid);
    const target = this.getMessage(jid, id);
    if (!target) return [];
    const older = this.all(
      `${MESSAGE_SELECT} WHERE m.chat_jid = ? AND (m.timestamp < ? OR (m.timestamp = ? AND m.seq < ?))
       ORDER BY m.timestamp DESC, m.seq DESC LIMIT ?`,
      jid,
      target.timestamp,
      target.timestamp,
      target.seq,
      clampLimit(before),
    ).map(rowToMessage);
    const newer = this.all(
      `${MESSAGE_SELECT} WHERE m.chat_jid = ? AND (m.timestamp > ? OR (m.timestamp = ? AND m.seq > ?))
       ORDER BY m.timestamp ASC, m.seq ASC LIMIT ?`,
      jid,
      target.timestamp,
      target.timestamp,
      target.seq,
      clampLimit(after),
    ).map(rowToMessage);
    return [...older.reverse(), target, ...newer];
  }

  searchMessages(query: string, chatJid: string | undefined, limit: number): Message[] {
    const fts = buildFtsQuery(query);
    if (!fts) return [];
    const params: SqlInputValue[] = [fts];
    let chatFilter = "";
    if (chatJid !== undefined) {
      chatFilter = "AND m.chat_jid = ?";
      params.push(canonicalJid(chatJid));
    }
    const sql = `
      SELECT m.*, ${SENDER_NAME_SQL} AS display_sender_name,
        (SELECT json_group_object(emoji, n) FROM (
           SELECT emoji, COUNT(*) AS n FROM reactions r
           WHERE r.chat_jid = m.chat_jid AND r.message_id = m.id GROUP BY emoji)) AS reactions_json
      FROM message_fts
      JOIN messages m ON m.seq = message_fts.rowid
      LEFT JOIN contacts sc ON sc.jid = m.sender_jid
      WHERE message_fts MATCH ? ${chatFilter} AND m.deleted = 0
      ORDER BY bm25(message_fts), m.timestamp DESC, m.seq DESC
      LIMIT ?`;
    return this.all(sql, ...params, clampLimit(limit)).map(rowToMessage);
  }

  patchMessage(
    chatJid: string,
    id: string,
    patch: Partial<Pick<Message, "text" | "edited" | "deleted" | "starred">>,
  ): void {
    const sets: string[] = [];
    const params: SqlInputValue[] = [];
    for (const key of Object.keys(PATCH_COLUMNS) as (keyof typeof PATCH_COLUMNS)[]) {
      const value = patch[key];
      if (value === undefined) continue;
      sets.push(`${PATCH_COLUMNS[key]} = ?`);
      params.push(typeof value === "boolean" ? (value ? 1 : 0) : value);
    }
    if (sets.length === 0) return;
    this.run(
      `UPDATE messages SET ${sets.join(", ")} WHERE chat_jid = ? AND id = ?`,
      ...params,
      canonicalJid(chatJid),
      id,
    );
  }

  applyReaction(chatJid: string, id: string, senderJid: string, emoji: string): void {
    const jid = canonicalJid(chatJid);
    const sender = canonicalJid(senderJid);
    if (emoji === "") {
      this.run(
        "DELETE FROM reactions WHERE chat_jid = ? AND message_id = ? AND sender_jid = ?",
        jid,
        id,
        sender,
      );
      return;
    }
    this.run(
      `INSERT INTO reactions (chat_jid, message_id, sender_jid, emoji) VALUES (?, ?, ?, ?)
       ON CONFLICT (chat_jid, message_id, sender_jid) DO UPDATE SET emoji = excluded.emoji`,
      jid,
      id,
      sender,
      emoji,
    );
  }

  setMediaPath(chatJid: string, id: string, localPath: string): void {
    const jid = canonicalJid(chatJid);
    const row = this.get("SELECT media_json FROM messages WHERE chat_jid = ? AND id = ?", jid, id);
    if (!row) return;
    const current: MediaInfo = row.media_json
      ? (JSON.parse(String(row.media_json)) as MediaInfo)
      : { mimetype: null, fileName: null, sizeBytes: null, durationSeconds: null, localPath: null };
    this.run(
      "UPDATE messages SET media_json = ? WHERE chat_jid = ? AND id = ?",
      JSON.stringify({ ...current, localPath }),
      jid,
      id,
    );
  }

  latestSeq(): number {
    // MAX(seq) reflects real messages (AUTOINCREMENT can "burn" values on update upserts).
    return Number(this.get("SELECT COALESCE(MAX(seq), 0) AS n FROM messages")?.n ?? 0);
  }

  messageCount(): number {
    return Number(this.get("SELECT COUNT(*) AS n FROM messages")?.n ?? 0);
  }

  // --- secret filter (secret_scrubs): only ids and state, never text ----------------

  /** Records the claimed message (idempotent). Returns true when the row is new. */
  recordSecretScrub(chatJid: string, messageId: string, receivedAt: number): boolean {
    const result = this.stmt(
      "INSERT OR IGNORE INTO secret_scrubs (chat_jid, message_id, received_at) VALUES (?, ?, ?)",
    ).run(canonicalJid(chatJid), messageId, receivedAt);
    return Number(result.changes) > 0;
  }

  getSecretScrub(chatJid: string, messageId: string): SecretScrubRow | null {
    const row = this.get(
      "SELECT chat_jid, message_id, received_at, state, attempts, next_attempt_at FROM secret_scrubs WHERE chat_jid = ? AND message_id = ?",
      canonicalJid(chatJid),
      messageId,
    );
    return row ? toSecretScrubRow(row) : null;
  }

  updateSecretScrub(
    chatJid: string,
    messageId: string,
    patch: { state: SecretScrubState; attempts: number; nextAttemptAt: number | null },
  ): void {
    this.run(
      "UPDATE secret_scrubs SET state = ?, attempts = ?, next_attempt_at = ? WHERE chat_jid = ? AND message_id = ?",
      patch.state,
      patch.attempts,
      patch.nextAttemptAt,
      canonicalJid(chatJid),
      messageId,
    );
  }

  /** Removals still to be completed (`pending`), to resume after a restart. */
  listPendingSecretScrubs(): SecretScrubRow[] {
    return this.all(
      "SELECT chat_jid, message_id, received_at, state, attempts, next_attempt_at FROM secret_scrubs WHERE state = 'pending' ORDER BY received_at",
    ).map(toSecretScrubRow);
  }

  /**
   * Deletes EVERYTHING the store keeps about a message: the row (the trigger removes the text from FTS), the
   * original in `raw_messages`, the reactions and, if it was the chat's last message, the preview (recomputed
   * from the most recent remaining one). Defense in depth: a message claimed before it is stored never reaches
   * this point with text, but an edit that turns into a code finds the old row.
   */
  purgeMessage(chatJid: string, id: string): void {
    const jid = canonicalJid(chatJid);
    this.transaction(() => {
      this.run("DELETE FROM messages WHERE chat_jid = ? AND id = ?", jid, id);
      this.run("DELETE FROM raw_messages WHERE chat_jid = ? AND id = ?", jid, id);
      this.run("DELETE FROM reactions WHERE chat_jid = ? AND message_id = ?", jid, id);
      const last = this.get(
        "SELECT timestamp, kind, text FROM messages WHERE chat_jid = ? ORDER BY timestamp DESC, seq DESC LIMIT 1",
        jid,
      );
      const chat = this.getChat(jid);
      if (chat) {
        this.run(
          "UPDATE chats SET last_message_at = ?, last_message_preview = ? WHERE jid = ?",
          last ? Number(last.timestamp) : null,
          last ? previewOf(last.text === null ? null : String(last.text), String(last.kind)) : null,
          jid,
        );
      }
    });
    // Compact the index so the deleted term does not survive in old segments.
    this.run("INSERT INTO message_fts (message_fts) VALUES ('optimize')");
  }

  // --- ephemeral secret messages (ephemeral_secrets): only ids, times and state, never text --------

  recordEphemeralSecret(entry: NewEphemeralSecret): boolean {
    const result = this.stmt(
      "INSERT OR IGNORE INTO ephemeral_secrets (chat_jid, message_id, session_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
    ).run(canonicalJid(entry.chatJid), entry.messageId, entry.sessionId, entry.createdAt, entry.expiresAt);
    return Number(result.changes) > 0;
  }

  hasEphemeralSecret(chatJid: string, messageId: string): boolean {
    return (
      this.get(
        "SELECT 1 AS found FROM ephemeral_secrets WHERE chat_jid = ? AND message_id = ?",
        canonicalJid(chatJid),
        messageId,
      ) !== null
    );
  }

  getEphemeralSecret(chatJid: string, messageId: string): EphemeralSecretRow | null {
    const row = this.get(
      `SELECT ${EPHEMERAL_SECRET_COLUMNS} FROM ephemeral_secrets WHERE chat_jid = ? AND message_id = ?`,
      canonicalJid(chatJid),
      messageId,
    );
    return row ? toEphemeralSecretRow(row) : null;
  }

  updateEphemeralSecret(
    chatJid: string,
    messageId: string,
    patch: {
      state: EphemeralSecretState;
      attempts: number;
      nextAttemptAt: number | null;
      ownerNotified?: boolean;
    },
  ): void {
    this.run(
      `UPDATE ephemeral_secrets SET state = ?, attempts = ?, next_attempt_at = ?,
         owner_notified = CASE WHEN ? IS NULL THEN owner_notified ELSE ? END
         WHERE chat_jid = ? AND message_id = ?`,
      patch.state,
      patch.attempts,
      patch.nextAttemptAt,
      patch.ownerNotified === undefined ? null : patch.ownerNotified ? 1 : 0,
      patch.ownerNotified === undefined ? null : patch.ownerNotified ? 1 : 0,
      canonicalJid(chatJid),
      messageId,
    );
  }

  listOpenEphemeralSecrets(): EphemeralSecretRow[] {
    return this.all(
      `SELECT ${EPHEMERAL_SECRET_COLUMNS} FROM ephemeral_secrets
         WHERE state = 'pending' OR (state = 'failed' AND owner_notified = 0) ORDER BY expires_at`,
    ).map(toEphemeralSecretRow);
  }

  purgeEphemeralSecretsBefore(beforeMs: number): number {
    const result = this.stmt(
      `DELETE FROM ephemeral_secrets WHERE created_at < ?
         AND (state = 'deleted' OR (state = 'failed' AND owner_notified = 1))`,
    ).run(beforeMs);
    return Number(result.changes);
  }

  // --- engine originals ----------------------------------------------------

  putRaw(
    chatJid: string,
    id: string,
    raw: Uint8Array,
    timestampMs: number,
    owner?: { senderJid: string | null; fromMe: boolean },
  ): boolean {
    if (timestampMs < this.now() - this.rawRetentionMs) return true;
    const jid = canonicalJid(chatJid);
    const result = this.stmt(
      `INSERT INTO raw_messages (chat_jid, id, timestamp, raw, from_me, sender_jid) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (chat_jid, id) DO UPDATE SET timestamp = excluded.timestamp, raw = excluded.raw,
         from_me = COALESCE(excluded.from_me, raw_messages.from_me),
         sender_jid = COALESCE(excluded.sender_jid, raw_messages.sender_jid)
       WHERE raw_messages.from_me IS NULL OR excluded.from_me IS NULL
         OR (raw_messages.from_me = excluded.from_me
             AND (excluded.sender_jid IS NULL OR raw_messages.sender_jid IS NULL
                  OR raw_messages.sender_jid = excluded.sender_jid))`,
    ).run(
      jid,
      id,
      timestampMs,
      raw,
      owner ? (owner.fromMe ? 1 : 0) : null,
      owner?.senderJid ? canonicalJid(owner.senderJid) : null,
    );
    if (Number(result.changes) === 0) {
      this.onIdConflict({ kind: "raw", chatJid: jid, id });
      return false;
    }
    return true;
  }

  getRaw(chatJid: string, id: string): Uint8Array | null {
    const row = this.get(
      "SELECT raw FROM raw_messages WHERE chat_jid = ? AND id = ?",
      canonicalJid(chatJid),
      id,
    );
    return row ? (row.raw as Uint8Array) : null;
  }

  deleteRaw(chatJid: string, id: string): void {
    this.run("DELETE FROM raw_messages WHERE chat_jid = ? AND id = ?", canonicalJid(chatJid), id);
  }

  pruneRaw(nowMs: number): number {
    const result = this.stmt("DELETE FROM raw_messages WHERE timestamp < ?").run(nowMs - this.rawRetentionMs);
    return Number(result.changes);
  }

  purgeRaw(): number {
    return Number(this.stmt("DELETE FROM raw_messages").run().changes);
  }

  purgeAll(): void {
    this.transaction(() => {
      for (const table of [
        "reactions",
        "messages",
        "raw_messages",
        "drafts",
        "chats",
        "contacts",
        "groups",
      ]) {
        this.db.exec(`DELETE FROM ${table}`);
      }
    });
  }

  // --- drafts -------------------------------------------------------------

  saveDraft(draft: Draft): void {
    this.run(
      `INSERT INTO drafts (id, chat_jid, kind, preview, payload_json, created_at, expires_at, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET chat_jid = excluded.chat_jid, kind = excluded.kind,
         preview = excluded.preview, payload_json = excluded.payload_json,
         created_at = excluded.created_at, expires_at = excluded.expires_at, status = excluded.status`,
      draft.id,
      canonicalJid(draft.chatJid),
      draft.kind,
      draft.preview,
      JSON.stringify(draft.payload ?? null),
      draft.createdAt,
      draft.expiresAt,
      draft.status,
    );
  }

  getDraft(id: string): Draft | null {
    const row = this.get("SELECT * FROM drafts WHERE id = ?", id);
    return row ? rowToDraft(row) : null;
  }

  /** Only `pending` drafts, most recent first. */
  listDrafts(): Draft[] {
    return this.all("SELECT * FROM drafts WHERE status = 'pending' ORDER BY created_at DESC, id").map(
      rowToDraft,
    );
  }

  setDraftStatus(id: string, status: Draft["status"]): void {
    this.run("UPDATE drafts SET status = ? WHERE id = ?", status, id);
  }

  claimDraft(id: string): boolean {
    const result = this.stmt(
      "UPDATE drafts SET status = 'confirmed' WHERE id = ? AND status = 'pending'",
    ).run(id);
    return Number(result.changes) === 1;
  }

  /** Marks as `expired` the pending drafts with `expiresAt <= now`. */
  expireDrafts(now: number): void {
    this.run("UPDATE drafts SET status = 'expired' WHERE status = 'pending' AND expires_at <= ?", now);
  }

  // --- audit -------------------------------------------------------------

  appendAudit(entry: Omit<AuditEntry, "id">): number {
    const result = this.stmt(
      "INSERT INTO audit (at, action, chat_jid, actor, outcome, detail) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(
      entry.at,
      entry.action,
      entry.chatJid ? canonicalJid(entry.chatJid) : null,
      entry.actor,
      entry.outcome,
      entry.detail,
    );
    return Number(result.lastInsertRowid);
  }

  updateAudit(id: number, patch: Pick<AuditEntry, "outcome" | "detail">): void {
    this.run("UPDATE audit SET outcome = ?, detail = ? WHERE id = ?", patch.outcome, patch.detail, id);
  }

  /** Most recent first. */
  listAudit(limit: number): AuditEntry[] {
    return this.all("SELECT * FROM audit ORDER BY id DESC LIMIT ?", clampLimit(limit)).map(rowToAudit);
  }

  /** Counts `ok` or `pending` audit entries (send in progress or interrupted) of a `send*`/`forward*` action with `at >= sinceMs`. */
  countSends(sinceMs: number, chatJid?: string): number {
    const actionFilter = SEND_ACTION_PREFIXES.map(() => "action LIKE ?").join(" OR ");
    const prefixes = SEND_ACTION_PREFIXES.map((p) => `${p}%`);
    const row =
      chatJid === undefined
        ? this.get(
            `SELECT COUNT(*) AS n FROM audit WHERE outcome IN ('ok', 'pending') AND at >= ? AND (${actionFilter})`,
            sinceMs,
            ...prefixes,
          )
        : this.get(
            `SELECT COUNT(*) AS n FROM audit WHERE outcome IN ('ok', 'pending') AND at >= ? AND chat_jid = ? AND (${actionFilter})`,
            sinceMs,
            canonicalJid(chatJid),
            ...prefixes,
          );
    return Number(row?.n ?? 0);
  }
}

// --- row mapping --------------------------------------------------------

/** exact = 3, prefix = 2, contains = 1, no match = 0 (both already normalized). */
function nameScore(query: string, candidate: unknown): number {
  if (typeof candidate !== "string" || candidate === "") return 0;
  if (candidate === query) return 3;
  if (candidate.startsWith(query)) return 2;
  return candidate.includes(query) ? 1 : 0;
}

function compareNames(a: Row, b: Row): number {
  return String(a.name_norm ?? a.push_norm ?? a.jid).localeCompare(
    String(b.name_norm ?? b.push_norm ?? b.jid),
  );
}

function rowToAlias(row: Row): Alias {
  return { alias: String(row.alias), jid: String(row.jid), createdAt: Number(row.created_at) };
}

function rowToChat(row: Row): Chat {
  const alias = (row.alias_name as string | null | undefined) ?? null;
  return {
    jid: String(row.jid),
    kind: row.kind as Chat["kind"],
    name: ((row.display_name ?? row.name) as string | null) ?? null,
    unreadCount: Number(row.unread_count),
    lastMessageAt: row.last_message_at === null ? null : Number(row.last_message_at),
    lastMessagePreview: (row.last_message_preview as string | null) ?? null,
    archived: row.archived === 1,
    pinned: row.pinned === 1,
    mutedUntil: row.muted_until === null ? null : Number(row.muted_until),
    ...(alias ? { alias } : {}),
  };
}

function rowToContact(row: Row): Contact {
  const verifiedName = (row.verified_name as string | null | undefined) ?? null;
  const alias = (row.alias_name as string | null | undefined) ?? null;
  return {
    jid: String(row.jid),
    phone: (row.phone as string | null) ?? null,
    name: (row.name as string | null) ?? null,
    pushName: (row.push_name as string | null) ?? null,
    ...(verifiedName ? { verifiedName } : {}),
    ...(alias ? { alias } : {}),
    isBusiness: row.is_business === 1,
  };
}

/** Chat without its own row, built from a known contact (name: saved > verified > pushName). */
function syntheticChat(contact: Contact): Chat {
  return {
    jid: contact.jid,
    kind: jidKind(contact.jid),
    name: contact.name ?? contact.verifiedName ?? contact.pushName ?? contact.alias ?? null,
    unreadCount: 0,
    lastMessageAt: null,
    lastMessagePreview: null,
    archived: false,
    pinned: false,
    mutedUntil: null,
    ...(contact.alias ? { alias: contact.alias } : {}),
  };
}

function rowToGroup(row: Row): GroupInfo {
  return {
    jid: String(row.jid),
    subject: String(row.subject),
    description: (row.description as string | null) ?? null,
    ownerJid: (row.owner_jid as string | null) ?? null,
    createdAt: row.created_at === null ? null : Number(row.created_at),
    announce: row.announce === 1,
    restrict: row.is_restricted === 1,
    participants: JSON.parse(String(row.participants_json)) as GroupParticipant[],
  };
}

function rowToMessage(row: Row): Message {
  return {
    id: String(row.id),
    chatJid: String(row.chat_jid),
    senderJid: (row.sender_jid as string | null) ?? null,
    senderName: ((row.display_sender_name ?? row.sender_name) as string | null) ?? null,
    fromMe: row.from_me === 1,
    timestamp: Number(row.timestamp),
    kind: row.kind as Message["kind"],
    text: (row.text as string | null) ?? null,
    quotedMessageId: (row.quoted_message_id as string | null) ?? null,
    forwarded: row.forwarded === 1,
    media: row.media_json ? (JSON.parse(String(row.media_json)) as MediaInfo) : null,
    starred: row.starred === 1,
    edited: row.edited === 1,
    deleted: row.deleted === 1,
    reactions: row.reactions_json ? (JSON.parse(String(row.reactions_json)) as Record<string, number>) : {},
    seq: Number(row.seq),
  };
}

function rowToDraft(row: Row): Draft {
  return {
    id: String(row.id),
    chatJid: String(row.chat_jid),
    kind: row.kind as Draft["kind"],
    preview: String(row.preview),
    payload: JSON.parse(String(row.payload_json)) as unknown,
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
    status: row.status as Draft["status"],
  };
}

function rowToAudit(row: Row): AuditEntry {
  return {
    id: Number(row.id),
    at: Number(row.at),
    action: String(row.action),
    chatJid: (row.chat_jid as string | null) ?? null,
    actor: row.actor as AuditEntry["actor"],
    outcome: row.outcome as AuditEntry["outcome"],
    detail: (row.detail as string | null) ?? null,
  };
}
