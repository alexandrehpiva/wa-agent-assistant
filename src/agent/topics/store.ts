/**
 * The assistant's per-topic working memory (`conversation_topics`), in `agent.sqlite`.
 *
 * The MODEL decides when to open, update or archive a topic (through the `wa_topics_save` tool); the daemon only
 * stores it, injects the `<conversation_topics>` block on every turn and applies a structural time ceiling
 * (`applyTimeCeiling`). The tables are created with `IF NOT EXISTS` (like `ConversationStore`), without a numbered
 * migration. There is no purge: old history stays reachable, so an archived topic only stops being included in the block.
 * The stored text is data: it is never interpreted here.
 */
import { randomBytes } from "node:crypto";
import { type Clock, systemClock } from "../../core/agent-ports.js";
import type { SqlDatabase, SqlInputValue } from "../../core/sql.js";
import { WaError } from "../../core/types.js";

/** Status of a topic. `dormant` and `archived` can also come from the time ceiling, without the model asking. */
export const TopicStatus = { Active: "active", Dormant: "dormant", Archived: "archived" } as const;
export type TopicStatus = (typeof TopicStatus)[keyof typeof TopicStatus];
export const TOPIC_STATUSES = [TopicStatus.Active, TopicStatus.Dormant, TopicStatus.Archived] as const;

/** Structural ceiling: an active topic not updated for longer than this becomes `dormant` (24 h). */
export const TOPIC_ACTIVE_MAX_IDLE_MS = 24 * 60 * 60 * 1000;
/** Structural ceiling: a topic dormant for longer than this becomes `archived` (7 days, counted from when it became dormant). */
export const TOPIC_DORMANT_MAX_IDLE_MS = 7 * 24 * 60 * 60 * 1000;

export const TOPIC_TITLE_MAX_CHARS = 120;
export const TOPIC_SUMMARY_MAX_CHARS = 2000;
export const TOPIC_SESSION_ID_MAX_CHARS = 200;
export const TOPIC_SESSION_NAME_MAX_CHARS = 200;
export const TOPIC_DEFAULT_LIST_LIMIT = 20;
export const TOPIC_MAX_LIST_LIMIT = 100;
const TOPIC_ID_PREFIX = "tpc_";
const TOPIC_ID_RANDOM_BYTES = 4;

export interface Topic {
  id: string;
  title: string;
  summary: string;
  status: TopicStatus;
  sessionId: string | null;
  sessionName: string | null;
  /** Written by a run that read third-party content: the text is untrusted data. */
  unverified: boolean;
  version: number;
  createdAt: number;
  updatedAt: number;
  createdRunId: string | null;
  updatedRunId: string | null;
}

/** One version of a topic (the current one is included). A null `runId` = change by the time ceiling or by the owner without a run. */
export interface TopicVersion {
  version: number;
  title: string;
  summary: string;
  status: TopicStatus;
  changedAt: number;
  runId: string | null;
}

export interface TopicWriteInput {
  title?: string | undefined;
  summary?: string | undefined;
  status?: TopicStatus | undefined;
  sessionId?: string | null | undefined;
  sessionName?: string | null | undefined;
}

export interface TopicWriteOrigin {
  runId: string | null;
  /** The writing run (or actor) is not trusted: the topic becomes `unverified`. */
  unverified: boolean;
}

export interface TopicListQuery {
  status?: TopicStatus | undefined;
  /** Word search over title and summary, accent-insensitive; includes archived topics when `status` is not given. */
  query?: string | undefined;
  limit?: number | undefined;
}

type Row = Record<string, SqlInputValue | undefined>;

const COLUMNS =
  "id, title, summary, status, session_id, session_name, unverified, version, created_at, updated_at, created_run_id, updated_run_id";

function toTopic(row: Row): Topic {
  return {
    id: String(row.id),
    title: String(row.title),
    summary: String(row.summary),
    status: row.status as TopicStatus,
    sessionId: (row.session_id as string | null) ?? null,
    sessionName: (row.session_name as string | null) ?? null,
    unverified: row.unverified === 1,
    version: Number(row.version),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    createdRunId: (row.created_run_id as string | null) ?? null,
    updatedRunId: (row.updated_run_id as string | null) ?? null,
  };
}

/**
 * A user/model query becomes a safe FTS5 expression: each word becomes a quoted prefix term, joined by AND. FTS5
 * operators typed in lose their meaning. Splitting words by Unicode class does not interpret natural language; it only
 * tokenizes the way the index itself does.
 */
function toFtsQuery(query: string): string | null {
  const words = query.normalize("NFKC").match(/[\p{L}\p{N}]+/gu) ?? [];
  if (words.length === 0) return null;
  return words
    .slice(0, 12)
    .map((w) => `"${w}"*`)
    .join(" ");
}

export class TopicStore {
  constructor(
    private readonly db: SqlDatabase,
    private readonly clock: Clock = systemClock,
  ) {
    db.exec(`
CREATE TABLE IF NOT EXISTS conversation_topics (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, summary TEXT NOT NULL, status TEXT NOT NULL,
  session_id TEXT, session_name TEXT, unverified INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, created_run_id TEXT, updated_run_id TEXT
);
CREATE INDEX IF NOT EXISTS conversation_topics_status ON conversation_topics (status, updated_at DESC);
CREATE TABLE IF NOT EXISTS conversation_topic_history (
  topic_id TEXT NOT NULL, version INTEGER NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL,
  status TEXT NOT NULL, changed_at INTEGER NOT NULL, run_id TEXT, PRIMARY KEY (topic_id, version)
) WITHOUT ROWID;
CREATE VIRTUAL TABLE IF NOT EXISTS conversation_topics_fts USING fts5(
  title, summary, content = 'conversation_topics', content_rowid = 'rowid',
  tokenize = 'unicode61 remove_diacritics 2'
);
CREATE TRIGGER IF NOT EXISTS conversation_topics_fts_insert AFTER INSERT ON conversation_topics BEGIN
  INSERT INTO conversation_topics_fts (rowid, title, summary) VALUES (new.rowid, new.title, new.summary);
END;
CREATE TRIGGER IF NOT EXISTS conversation_topics_fts_delete AFTER DELETE ON conversation_topics BEGIN
  INSERT INTO conversation_topics_fts (conversation_topics_fts, rowid, title, summary)
    VALUES ('delete', old.rowid, old.title, old.summary);
END;
CREATE TRIGGER IF NOT EXISTS conversation_topics_fts_update AFTER UPDATE OF title, summary ON conversation_topics BEGIN
  INSERT INTO conversation_topics_fts (conversation_topics_fts, rowid, title, summary)
    VALUES ('delete', old.rowid, old.title, old.summary);
  INSERT INTO conversation_topics_fts (rowid, title, summary) VALUES (new.rowid, new.title, new.summary);
END;
`);
  }

  get(id: string): Topic | null {
    const row = this.db.prepare(`SELECT ${COLUMNS} FROM conversation_topics WHERE id = ?`).get(id);
    return row ? toTopic(row) : null;
  }

  /** All versions, from the oldest to the current one. */
  history(id: string): TopicVersion[] {
    const rows = this.db
      .prepare(
        "SELECT version, title, summary, status, changed_at, run_id FROM conversation_topic_history WHERE topic_id = ? ORDER BY version ASC",
      )
      .all(id);
    return rows.map((r) => ({
      version: Number(r.version),
      title: String(r.title),
      summary: String(r.summary),
      status: r.status as TopicStatus,
      changedAt: Number(r.changed_at),
      runId: (r.run_id as string | null) ?? null,
    }));
  }

  /**
   * Lists from the most recent to the oldest. Without `status` and `query`: active and dormant topics (what is still
   * in progress). With `query` and no `status`: every status, archived included.
   */
  list(q: TopicListQuery = {}): Topic[] {
    const limit = Math.min(
      Math.max(1, Math.trunc(q.limit ?? TOPIC_DEFAULT_LIST_LIMIT)),
      TOPIC_MAX_LIST_LIMIT,
    );
    const where: string[] = [];
    const params: SqlInputValue[] = [];
    if (q.status) {
      where.push("t.status = ?");
      params.push(q.status);
    } else if (q.query === undefined) {
      where.push("t.status IN (?, ?)");
      params.push(TopicStatus.Active, TopicStatus.Dormant);
    }
    let from = "conversation_topics t";
    if (q.query !== undefined) {
      const match = toFtsQuery(q.query);
      if (!match) return [];
      from = "conversation_topics_fts JOIN conversation_topics t ON t.rowid = conversation_topics_fts.rowid";
      where.push("conversation_topics_fts MATCH ?");
      params.push(match);
    }
    const cols = COLUMNS.split(", ")
      .map((c) => `t.${c}`)
      .join(", ");
    const sql = `SELECT ${cols} FROM ${from}${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY t.updated_at DESC, t.id ASC LIMIT ?`;
    return this.db
      .prepare(sql)
      .all(...params, limit)
      .map(toTopic);
  }

  /** How many topics there are in each status (the block says how many archived ones exist). */
  counts(): Record<TopicStatus, number> {
    const out: Record<TopicStatus, number> = {
      [TopicStatus.Active]: 0,
      [TopicStatus.Dormant]: 0,
      [TopicStatus.Archived]: 0,
    };
    const rows = this.db
      .prepare("SELECT status, COUNT(*) AS n FROM conversation_topics GROUP BY status")
      .all();
    for (const r of rows) out[r.status as TopicStatus] = Number(r.n);
    return out;
  }

  /** Creates a topic (status `active` when not given). */
  create(input: TopicWriteInput & { title: string; summary: string }, origin: TopicWriteOrigin): Topic {
    const title = this.checkTitle(input.title);
    const summary = this.checkSummary(input.summary);
    const sessionId = this.checkOptional(input.sessionId, TOPIC_SESSION_ID_MAX_CHARS, "sessionId");
    const sessionName = this.checkOptional(input.sessionName, TOPIC_SESSION_NAME_MAX_CHARS, "sessionName");
    const status = input.status ?? TopicStatus.Active;
    return this.transaction(() => {
      const now = this.clock.now();
      const id = `${TOPIC_ID_PREFIX}${randomBytes(TOPIC_ID_RANDOM_BYTES).toString("hex")}`;
      this.db
        .prepare(`INSERT INTO conversation_topics (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`)
        .run(
          id,
          title,
          summary,
          status,
          sessionId,
          sessionName,
          origin.unverified ? 1 : 0,
          now,
          now,
          origin.runId,
          origin.runId,
        );
      this.writeHistory(id, 1, { title, summary, status }, now, origin.runId);
      return this.require(id);
    });
  }

  /**
   * Updates a topic. A field not given does not change. Status not given = `active`: touching the topic puts it back
   * in progress (moving to dormant/archived is done by the time ceiling or by an explicit request). Each update is a
   * new version in the history. Updating from an untrusted origin leaves the topic `unverified`; the opposite (a
   * trusted origin) does not remove the label, only `markVerified` does (owner only).
   */
  update(id: string, patch: TopicWriteInput, origin: TopicWriteOrigin): Topic {
    return this.transaction(() => {
      const current = this.require(id);
      const title = patch.title === undefined ? current.title : this.checkTitle(patch.title);
      const summary = patch.summary === undefined ? current.summary : this.checkSummary(patch.summary);
      const sessionId =
        patch.sessionId === undefined
          ? current.sessionId
          : this.checkOptional(patch.sessionId, TOPIC_SESSION_ID_MAX_CHARS, "sessionId");
      const sessionName =
        patch.sessionName === undefined
          ? current.sessionName
          : this.checkOptional(patch.sessionName, TOPIC_SESSION_NAME_MAX_CHARS, "sessionName");
      const status = patch.status ?? TopicStatus.Active;
      const unverified = current.unverified || origin.unverified;
      const now = this.clock.now();
      const version = current.version + 1;
      this.db
        .prepare(
          `UPDATE conversation_topics SET title = ?, summary = ?, status = ?, session_id = ?, session_name = ?,
             unverified = ?, version = ?, updated_at = ?, updated_run_id = ? WHERE id = ?`,
        )
        .run(
          title,
          summary,
          status,
          sessionId,
          sessionName,
          unverified ? 1 : 0,
          version,
          now,
          origin.runId,
          id,
        );
      this.writeHistory(id, version, { title, summary, status }, now, origin.runId);
      return this.require(id);
    });
  }

  /** The owner reviewed the topic: removes the `unverified` label (provenance metadata, no new version). */
  markVerified(id: string): Topic {
    this.require(id);
    this.db.prepare("UPDATE conversation_topics SET unverified = 0 WHERE id = ?").run(id);
    return this.require(id);
  }

  /**
   * Structural time ceiling: dormant for longer than `TOPIC_DORMANT_MAX_IDLE_MS` becomes `archived`; active and not
   * updated for longer than `TOPIC_ACTIVE_MAX_IDLE_MS` becomes `dormant`. Each change is a history version with a null
   * `run_id` and `updated_at` = now, so the dormant 7 days count from when it became dormant. Archiving runs first, so
   * a topic that just became dormant is not archived in the same pass. Returns how many topics changed.
   */
  applyTimeCeiling(): { dormant: number; archived: number } {
    const now = this.clock.now();
    return this.transaction(() => {
      const archived = this.moveStale(
        TopicStatus.Dormant,
        TopicStatus.Archived,
        now - TOPIC_DORMANT_MAX_IDLE_MS,
        now,
      );
      const dormant = this.moveStale(
        TopicStatus.Active,
        TopicStatus.Dormant,
        now - TOPIC_ACTIVE_MAX_IDLE_MS,
        now,
      );
      return { dormant, archived };
    });
  }

  private moveStale(from: TopicStatus, to: TopicStatus, cutoff: number, now: number): number {
    const rows = this.db
      .prepare(`SELECT ${COLUMNS} FROM conversation_topics WHERE status = ? AND updated_at < ?`)
      .all(from, cutoff)
      .map(toTopic);
    for (const topic of rows) {
      const version = topic.version + 1;
      this.db
        .prepare(
          "UPDATE conversation_topics SET status = ?, version = ?, updated_at = ?, updated_run_id = NULL WHERE id = ?",
        )
        .run(to, version, now, topic.id);
      this.writeHistory(
        topic.id,
        version,
        { title: topic.title, summary: topic.summary, status: to },
        now,
        null,
      );
    }
    return rows.length;
  }

  private writeHistory(
    id: string,
    version: number,
    state: { title: string; summary: string; status: TopicStatus },
    at: number,
    runId: string | null,
  ): void {
    this.db
      .prepare(
        "INSERT INTO conversation_topic_history (topic_id, version, title, summary, status, changed_at, run_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(id, version, state.title, state.summary, state.status, at, runId);
  }

  private require(id: string): Topic {
    const topic = this.get(id);
    if (!topic) throw new WaError("NOT_FOUND", `Topic "${id}" not found.`);
    return topic;
  }

  private checkTitle(title: string): string {
    const clean = title.trim();
    if (clean.length === 0) throw new WaError("INVALID_INPUT", "A topic needs a title.");
    if (clean.length > TOPIC_TITLE_MAX_CHARS) {
      throw new WaError("INVALID_INPUT", `Topic title too long (max ${TOPIC_TITLE_MAX_CHARS} characters).`);
    }
    return clean;
  }

  private checkSummary(summary: string): string {
    const clean = summary.trim();
    if (clean.length === 0) throw new WaError("INVALID_INPUT", "A topic needs a summary.");
    if (clean.length > TOPIC_SUMMARY_MAX_CHARS) {
      throw new WaError(
        "INVALID_INPUT",
        `Topic summary too long (max ${TOPIC_SUMMARY_MAX_CHARS} characters).`,
      );
    }
    return clean;
  }

  /** Optional text (linked session): empty becomes `null`; `null` clears the field. */
  private checkOptional(value: string | null | undefined, max: number, field: string): string | null {
    if (value === null || value === undefined) return null;
    const clean = value.trim();
    if (clean.length === 0) return null;
    if (clean.length > max)
      throw new WaError("INVALID_INPUT", `Topic ${field} too long (max ${max} characters).`);
    return clean;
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
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // the original error is what matters
      }
      throw error;
    }
  }
}
