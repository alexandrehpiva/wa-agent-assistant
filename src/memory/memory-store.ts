/**
 * `SqliteMemoryStore`: assistant memory on top of `node:sqlite` (agent.sqlite). Per-version history,
 * accent-insensitive FTS5 search, 30-day soft delete and size limits. Synchronous, like `node:sqlite`.
 * Input text is data from the owner or the assistant: it is never interpreted, only stored.
 */
import { randomBytes } from "node:crypto";
import {
  type Clock,
  type MemoryEntry,
  MemoryKind,
  type MemorySource,
  type MemoryStore,
  systemClock,
} from "../core/agent-ports.js";
import type { SqlDatabase, SqlInputValue } from "../core/sql.js";
import { WaError } from "../core/types.js";
import { rollbackQuietly } from "../store/migrations.js";

export const DEFAULT_MEMORY_LIMITS = { maxEntries: 500, maxEntryChars: 2000, maxTitleChars: 200 } as const;
export const MAX_TAGS = 10;
export const MAX_TAG_CHARS = 40;
/** How long archived entries are kept before the permanent purge. */
export const ARCHIVE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export interface MemoryLimits {
  maxEntries: number;
  maxEntryChars: number;
  maxTitleChars: number;
}

export interface MemoryStoreOptions {
  clock?: Clock;
  limits?: Partial<MemoryLimits>;
}

interface EntryRow {
  id: string;
  title: string;
  body: string;
  tags_json: string;
  pinned: number;
  source: string;
  unverified: number;
  status: string;
  version: number;
  created_at: number;
  updated_at: number;
  kind: string | null;
  owner_words: string | null;
}

const COLUMNS =
  "id, title, body, tags_json, pinned, source, unverified, status, version, created_at, updated_at, kind, owner_words";
/** Cap on the owner's words stored alongside a directive. */
export const MAX_OWNER_WORDS_CHARS = 4000;
const DEFAULT_LIST_LIMIT = 100;
const MAX_LIST_LIMIT = 1000;

function toEntry(row: EntryRow): MemoryEntry {
  let tags: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.tags_json);
    if (Array.isArray(parsed)) tags = parsed.filter((t): t is string => typeof t === "string");
  } catch {
    tags = [];
  }
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    tags,
    pinned: row.pinned === 1,
    source: row.source as MemorySource,
    unverified: row.unverified === 1,
    status: row.status === "archived" ? "archived" : "active",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
    kind: row.kind === MemoryKind.Directive ? MemoryKind.Directive : MemoryKind.Note,
    ownerWords: row.owner_words,
  };
}

/** The owner's words stored with the directive (truncated at the cap, never rejected for size). */
function checkOwnerWords(words: string | null | undefined): string | null {
  const text = (words ?? "").trim();
  if (text === "") return null;
  const chars = [...text];
  return chars.length > MAX_OWNER_WORDS_CHARS ? `${chars.slice(0, MAX_OWNER_WORDS_CHARS).join("")}…` : text;
}

/** Normalizes tags: lowercase, trimmed, unique, within limits. */
export function normalizeTags(tags: readonly string[] | undefined): string[] {
  const out: string[] = [];
  for (const raw of tags ?? []) {
    const tag = raw.trim().toLowerCase();
    if (!tag) continue;
    if (tag.length > MAX_TAG_CHARS) {
      throw new WaError("INVALID_INPUT", `Tag too long (max ${MAX_TAG_CHARS} characters).`);
    }
    if (!out.includes(tag)) out.push(tag);
  }
  if (out.length > MAX_TAGS) throw new WaError("INVALID_INPUT", `Too many tags (max ${MAX_TAGS}).`);
  return out;
}

/**
 * Turns the user's query into a safe FTS5 expression: each word becomes a quoted prefix term,
 * joined with AND. FTS5 operators typed by the user lose their meaning.
 */
export function toFtsQuery(query: string, mode: "all" | "any" = "all"): string | null {
  const words = query.normalize("NFKC").match(/[\p{L}\p{N}]+/gu) ?? [];
  // In "any" mode (relevance for injection) words of 1 to 2 letters are noise and are dropped.
  const usable = mode === "any" ? words.filter((w) => w.length >= 3) : words;
  if (usable.length === 0) return null;
  return usable
    .slice(0, 12)
    .map((w) => `"${w}"*`)
    .join(mode === "any" ? " OR " : " ");
}

export interface MemoryExportRecord extends MemoryEntry {
  history: { version: number; title: string; body: string; at: number; by: MemorySource }[];
}

export class SqliteMemoryStore implements MemoryStore {
  private readonly clock: Clock;
  readonly limits: MemoryLimits;

  constructor(
    private readonly db: SqlDatabase,
    options: MemoryStoreOptions = {},
  ) {
    this.clock = options.clock ?? systemClock;
    this.limits = { ...DEFAULT_MEMORY_LIMITS, ...options.limits };
    this.ensureColumn("memory_entries", "kind", `TEXT NOT NULL DEFAULT '${MemoryKind.Note}'`);
    this.ensureColumn("memory_entries", "owner_words", "TEXT");
    // The owner's words are part of each version, so `revert` restores them together with the text.
    this.ensureColumn("memory_history", "owner_words", "TEXT");
  }

  /**
   * Additive columns on every open (idempotent): they do not shift the numbered versions of the migration list.
   * Does nothing when the table is missing (database not migrated yet).
   */
  private ensureColumn(table: "memory_entries" | "memory_history", column: string, definition: string): void {
    const exists = this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table);
    if (!exists) return;
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (!columns.some((c) => c.name === column))
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }

  list(
    q: { tag?: string; status?: "active" | "archived"; limit?: number; kind?: MemoryKind } = {},
  ): MemoryEntry[] {
    const limit = Math.min(Math.max(1, Math.trunc(q.limit ?? DEFAULT_LIST_LIMIT)), MAX_LIST_LIMIT);
    const params: SqlInputValue[] = [q.status ?? "active"];
    let sql = `SELECT ${COLUMNS} FROM memory_entries WHERE status = ?`;
    if (q.kind) {
      sql += " AND kind = ?";
      params.push(q.kind);
    }
    if (q.tag) {
      // Tags are stored normalized as JSON; the exact element lookup uses json_each.
      sql += " AND EXISTS (SELECT 1 FROM json_each(memory_entries.tags_json) WHERE value = ?)";
      params.push(q.tag.trim().toLowerCase());
    }
    sql += " ORDER BY pinned DESC, updated_at DESC, id ASC LIMIT ?";
    params.push(limit);
    return (this.db.prepare(sql).all(...params) as unknown as EntryRow[]).map(toEntry);
  }

  get(id: string): MemoryEntry | null {
    const row = this.db.prepare(`SELECT ${COLUMNS} FROM memory_entries WHERE id = ?`).get(id) as
      | EntryRow
      | undefined;
    return row ? toEntry(row) : null;
  }

  /** FTS5 search (title and body), accent- and case-insensitive, active entries only. */
  search(query: string, limit: number, mode: "all" | "any" = "all"): MemoryEntry[] {
    const match = toFtsQuery(query, mode);
    if (!match) return [];
    const capped = Math.min(Math.max(1, Math.trunc(limit)), MAX_LIST_LIMIT);
    const cols = COLUMNS.split(", ")
      .map((c) => `e.${c}`)
      .join(", ");
    const rows = this.db
      .prepare(
        `SELECT ${cols} FROM memory_fts JOIN memory_entries e ON e.rowid = memory_fts.rowid
         WHERE memory_fts MATCH ? AND e.status = 'active' ORDER BY rank, e.updated_at DESC LIMIT ?`,
      )
      .all(match, capped) as unknown as EntryRow[];
    return rows.map(toEntry);
  }

  add(
    input: {
      title: string;
      body: string;
      tags?: string[];
      pinned?: boolean;
      kind?: MemoryKind;
      ownerWords?: string | null;
    },
    by: { source: MemorySource; runId?: string; unverified?: boolean },
  ): MemoryEntry {
    const title = this.checkTitle(input.title);
    const body = this.checkBody(input.body);
    const tags = normalizeTags(input.tags);
    const ownerWords = checkOwnerWords(input.ownerWords);
    return this.transaction(() => {
      const active = this.db
        .prepare("SELECT COUNT(*) AS n FROM memory_entries WHERE status = 'active'")
        .get() as {
        n: number;
      };
      if (active.n >= this.limits.maxEntries) {
        throw new WaError(
          "INVALID_INPUT",
          `Memory is full (${this.limits.maxEntries} entries). Archive an entry first.`,
          { maxEntries: this.limits.maxEntries },
        );
      }
      const now = this.clock.now();
      const id = this.newId();
      this.db
        .prepare(
          `INSERT INTO memory_entries (id, title, body, tags_json, pinned, source, unverified, status, version,
             created_at, updated_at, created_run_id, kind, owner_words)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'active', 1, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          title,
          body,
          JSON.stringify(tags),
          input.pinned ? 1 : 0,
          by.source,
          by.unverified ? 1 : 0,
          now,
          now,
          by.runId ?? null,
          input.kind ?? MemoryKind.Note,
          ownerWords,
        );
      this.writeHistory(id, 1, { title, body, ownerWords }, now, by.source, by.runId);
      return this.require(id);
    });
  }

  update(
    id: string,
    patch: Partial<Pick<MemoryEntry, "title" | "body" | "tags" | "pinned" | "ownerWords">>,
    by: { source: MemorySource; runId?: string },
  ): MemoryEntry {
    return this.transaction(() => {
      const current = this.requireActive(id);
      // The owner's words behind a directive edit replace the previous ones; the earlier words stay in the
      // previous history version, together with that version's text.
      const ownerWords =
        patch.ownerWords === undefined ? (current.ownerWords ?? null) : checkOwnerWords(patch.ownerWords);
      const title = patch.title === undefined ? current.title : this.checkTitle(patch.title);
      const body = patch.body === undefined ? current.body : this.checkBody(patch.body);
      const tags = patch.tags === undefined ? current.tags : normalizeTags(patch.tags);
      const pinned = patch.pinned === undefined ? current.pinned : patch.pinned;
      const contentChanged =
        title !== current.title || body !== current.body || ownerWords !== (current.ownerWords ?? null);
      const now = this.clock.now();
      const version = contentChanged ? current.version + 1 : current.version;
      this.db
        .prepare(
          "UPDATE memory_entries SET title = ?, body = ?, tags_json = ?, pinned = ?, version = ?, updated_at = ?, owner_words = ? WHERE id = ?",
        )
        .run(title, body, JSON.stringify(tags), pinned ? 1 : 0, version, now, ownerWords, id);
      if (contentChanged)
        this.writeHistory(id, version, { title, body, ownerWords }, now, by.source, by.runId);
      return this.require(id);
    });
  }

  /** Soft delete: disappears from lists, searches and injection; the permanent purge comes after 30 days. Idempotent. */
  archive(id: string, by: { source: MemorySource }): void {
    void by;
    const current = this.get(id);
    if (!current) throw new WaError("NOT_FOUND", `Memory entry "${id}" not found.`);
    if (current.status === "archived") return;
    const now = this.clock.now();
    this.db
      .prepare("UPDATE memory_entries SET status = 'archived', archived_at = ?, updated_at = ? WHERE id = ?")
      .run(now, now, id);
  }

  history(id: string): { version: number; body: string; at: number; by: MemorySource }[] {
    const rows = this.db
      .prepare(
        "SELECT version, body, changed_at, changed_by FROM memory_history WHERE entry_id = ? ORDER BY version ASC",
      )
      .all(id) as unknown as { version: number; body: string; changed_at: number; changed_by: string }[];
    return rows.map((r) => ({
      version: r.version,
      body: r.body,
      at: r.changed_at,
      by: r.changed_by as MemorySource,
    }));
  }

  /**
   * Restores the title, body and the owner's words of an earlier version as a NEW version (history is never
   * rewritten).
   */
  revert(id: string, version: number, by: { source: MemorySource }): MemoryEntry {
    return this.transaction(() => {
      const current = this.requireActive(id);
      const target = this.db
        .prepare("SELECT title, body, owner_words FROM memory_history WHERE entry_id = ? AND version = ?")
        .get(id, version) as { title: string; body: string; owner_words: string | null } | undefined;
      if (!target) throw new WaError("NOT_FOUND", `Memory entry "${id}" has no version ${version}.`);
      const next = current.version + 1;
      const now = this.clock.now();
      this.db
        .prepare(
          "UPDATE memory_entries SET title = ?, body = ?, owner_words = ?, version = ?, updated_at = ? WHERE id = ?",
        )
        .run(target.title, target.body, target.owner_words, next, now, id);
      this.writeHistory(
        id,
        next,
        { title: target.title, body: target.body, ownerWords: target.owner_words },
        now,
        by.source,
        undefined,
      );
      return this.require(id);
    });
  }

  /** Imports several entries at once, all or nothing (respects each entry's limits and the total). */
  importMany(
    items: { title: string; body: string; tags?: string[]; pinned?: boolean }[],
    by: { source: MemorySource; unverified?: boolean },
  ): MemoryEntry[] {
    return this.transaction(() => items.map((item) => this.add(item, by)));
  }

  /** Marks (or unmarks) the entry as unverified without creating a version: it is provenance metadata. */
  setUnverified(id: string, unverified: boolean): MemoryEntry {
    this.require(id);
    this.db.prepare("UPDATE memory_entries SET unverified = ? WHERE id = ?").run(unverified ? 1 : 0, id);
    return this.require(id);
  }

  /** Permanently removes entries archived for more than 30 days (entry and history). Returns how many. */
  purgeArchived(): number {
    const cutoff = this.clock.now() - ARCHIVE_RETENTION_MS;
    return this.transaction(() => {
      const ids = (
        this.db
          .prepare("SELECT id FROM memory_entries WHERE status = 'archived' AND archived_at <= ?")
          .all(cutoff) as unknown as { id: string }[]
      ).map((r) => r.id);
      for (const id of ids) {
        this.db.prepare("DELETE FROM memory_history WHERE entry_id = ?").run(id);
        this.db.prepare("DELETE FROM memory_entries WHERE id = ?").run(id);
      }
      return ids.length;
    });
  }

  /** All entries (active and archived) with history, for `wa memory export`. */
  exportAll(): MemoryExportRecord[] {
    const rows = this.db
      .prepare(`SELECT ${COLUMNS} FROM memory_entries ORDER BY created_at ASC, id ASC`)
      .all() as unknown as EntryRow[];
    return rows.map((row) => {
      const history = this.db
        .prepare(
          "SELECT version, title, body, changed_at, changed_by FROM memory_history WHERE entry_id = ? ORDER BY version ASC",
        )
        .all(row.id) as unknown as {
        version: number;
        title: string;
        body: string;
        changed_at: number;
        changed_by: string;
      }[];
      return {
        ...toEntry(row),
        history: history.map((h) => ({
          version: h.version,
          title: h.title,
          body: h.body,
          at: h.changed_at,
          by: h.changed_by as MemorySource,
        })),
      };
    });
  }

  private checkTitle(raw: string): string {
    const title = raw.trim();
    if (!title) throw new WaError("INVALID_INPUT", "Memory title must not be empty.");
    if (title.length > this.limits.maxTitleChars) {
      throw new WaError(
        "INVALID_INPUT",
        `Memory title too long (max ${this.limits.maxTitleChars} characters).`,
      );
    }
    return title;
  }

  private checkBody(raw: string): string {
    const body = raw.trim();
    if (!body) throw new WaError("INVALID_INPUT", "Memory body must not be empty.");
    if (body.length > this.limits.maxEntryChars) {
      throw new WaError(
        "INVALID_INPUT",
        `Memory body too long (${body.length} > ${this.limits.maxEntryChars} characters).`,
        { maxEntryChars: this.limits.maxEntryChars },
      );
    }
    return body;
  }

  private require(id: string): MemoryEntry {
    const entry = this.get(id);
    if (!entry) throw new WaError("NOT_FOUND", `Memory entry "${id}" not found.`);
    return entry;
  }

  private requireActive(id: string): MemoryEntry {
    const entry = this.require(id);
    if (entry.status !== "active") throw new WaError("NOT_FOUND", `Memory entry "${id}" is archived.`);
    return entry;
  }

  private writeHistory(
    id: string,
    version: number,
    content: { title: string; body: string; ownerWords: string | null },
    at: number,
    by: MemorySource,
    runId: string | undefined,
  ): void {
    this.db
      .prepare(
        "INSERT INTO memory_history (entry_id, version, title, body, changed_at, changed_by, run_id, owner_words) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(id, version, content.title, content.body, at, by, runId ?? null, content.ownerWords);
  }

  private newId(): string {
    return `mem_${randomBytes(5).toString("hex")}`;
  }

  /** One-level nestable transaction: the outer `BEGIN IMMEDIATE` covers the inner calls. */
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
}
