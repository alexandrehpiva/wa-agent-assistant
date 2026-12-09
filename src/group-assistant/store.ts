/**
 * Group assistant store, in `agent.sqlite`: messages already seen (no duplicates, even after a restart), replies
 * sent (hourly cap) and the template of each scheduled routine (the original command, saved before any change).
 * No message text is kept here: only id, instant and outcome.
 */
import type { SqlDatabase } from "../core/sql.js";
import type { GroupOutcome } from "./constants.js";
import { LIST_SCHEMA_SQL } from "./shopping-list.js";

export const GROUP_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS group_assistant_seen (
  chat_jid TEXT NOT NULL,
  message_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  PRIMARY KEY (chat_jid, message_id)
);
CREATE INDEX IF NOT EXISTS idx_group_assistant_seen_at ON group_assistant_seen (at);
CREATE TABLE IF NOT EXISTS group_assistant_replies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_jid TEXT NOT NULL,
  at INTEGER NOT NULL,
  run_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_group_assistant_replies_at ON group_assistant_replies (chat_jid, at);
CREATE TABLE IF NOT EXISTS group_assistant_photos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_jid TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_group_assistant_photos_at ON group_assistant_photos (chat_jid, at);
CREATE TABLE IF NOT EXISTS group_assistant_runs (
  trace_id TEXT PRIMARY KEY,
  chat_jid TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  outcome TEXT,
  tools INTEGER NOT NULL DEFAULT 0,
  file TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_group_assistant_runs_at ON group_assistant_runs (started_at);
CREATE TABLE IF NOT EXISTS group_assistant_templates (
  routine TEXT PRIMARY KEY,
  template_json TEXT NOT NULL,
  saved_at INTEGER NOT NULL
);
${LIST_SCHEMA_SQL}`;

/** Migration for the assistant runtime's `laterMigrations` (after the watch). */
export const groupAssistantMigration = {
  name: "group-assistant",
  up(db: SqlDatabase): void {
    db.exec(GROUP_SCHEMA_SQL);
  },
};

export interface GroupStore {
  /** Atomically reserves the message; `false` if it was already seen (duplicate). */
  claim(chatJid: string, messageId: string, at: number): boolean;
  setOutcome(chatJid: string, messageId: string, outcome: GroupOutcome): void;
  /**
   * Atomically reserves again an already-seen message whose outcome is in `outcomes` (nothing answered, nothing in
   * progress). `false` if the outcome is another one (already answered, in progress or deliberately left unanswered).
   */
  reclaim(chatJid: string, messageId: string, outcomes: readonly GroupOutcome[]): boolean;
  /** At startup nothing is in progress: everything left `claimed` becomes `interrupted` (reprocessable). Returns how many. */
  interruptClaimed(): number;
  recordReply(chatJid: string, at: number, runId: string | null): void;
  repliesSince(chatJid: string, since: number): number;
  recordPhoto(chatJid: string, at: number): void;
  photosSince(chatJid: string, since: number): number;
  template(routine: string): string | null;
  saveTemplate(routine: string, json: string, at: number): void;
  prune(olderThan: number): void;
  /** Index of the run traces (the content lives in the JSONL files). */
  traceStart(row: { id: string; groupJid: string; startedAt: number; file: string }): void;
  traceEnd(id: string, endedAt: number, outcome: string, tools: number): void;
  traceList(sinceMs: number, limit: number): TraceIndexEntry[];
  traceForget(olderThan: number): void;
}

export interface TraceIndexEntry {
  id: string;
  groupJid: string;
  startedAt: number;
  endedAt: number | null;
  outcome: string | null;
  tools: number;
  file: string;
}

export class SqliteGroupStore implements GroupStore {
  constructor(private readonly db: SqlDatabase) {
    db.exec(GROUP_SCHEMA_SQL);
  }

  claim(chatJid: string, messageId: string, at: number): boolean {
    const result = this.db
      .prepare(
        "INSERT OR IGNORE INTO group_assistant_seen (chat_jid, message_id, at, outcome) VALUES (?, ?, ?, ?)",
      )
      .run(chatJid.toLowerCase(), messageId, at, "claimed" satisfies GroupOutcome);
    return Number(result.changes) > 0;
  }

  setOutcome(chatJid: string, messageId: string, outcome: GroupOutcome): void {
    this.db
      .prepare("UPDATE group_assistant_seen SET outcome = ? WHERE chat_jid = ? AND message_id = ?")
      .run(outcome, chatJid.toLowerCase(), messageId);
  }

  reclaim(chatJid: string, messageId: string, outcomes: readonly GroupOutcome[]): boolean {
    if (outcomes.length === 0) return false;
    const marks = outcomes.map(() => "?").join(",");
    const result = this.db
      .prepare(
        `UPDATE group_assistant_seen SET outcome = ? WHERE chat_jid = ? AND message_id = ? AND outcome IN (${marks})`,
      )
      .run("claimed" satisfies GroupOutcome, chatJid.toLowerCase(), messageId, ...outcomes);
    return Number(result.changes) > 0;
  }

  interruptClaimed(): number {
    const result = this.db
      .prepare("UPDATE group_assistant_seen SET outcome = ? WHERE outcome = ?")
      .run("interrupted" satisfies GroupOutcome, "claimed" satisfies GroupOutcome);
    return Number(result.changes);
  }

  recordReply(chatJid: string, at: number, runId: string | null): void {
    this.db
      .prepare("INSERT INTO group_assistant_replies (chat_jid, at, run_id) VALUES (?, ?, ?)")
      .run(chatJid.toLowerCase(), at, runId);
  }

  repliesSince(chatJid: string, since: number): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM group_assistant_replies WHERE chat_jid = ? AND at > ?")
      .get(chatJid.toLowerCase(), since);
    return Number(row?.n ?? 0);
  }

  recordPhoto(chatJid: string, at: number): void {
    this.db
      .prepare("INSERT INTO group_assistant_photos (chat_jid, at) VALUES (?, ?)")
      .run(chatJid.toLowerCase(), at);
  }

  photosSince(chatJid: string, since: number): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM group_assistant_photos WHERE chat_jid = ? AND at > ?")
      .get(chatJid.toLowerCase(), since);
    return Number(row?.n ?? 0);
  }

  template(routine: string): string | null {
    const row = this.db
      .prepare("SELECT template_json FROM group_assistant_templates WHERE routine = ?")
      .get(routine);
    return typeof row?.template_json === "string" ? row.template_json : null;
  }

  saveTemplate(routine: string, json: string, at: number): void {
    this.db
      .prepare(
        "INSERT INTO group_assistant_templates (routine, template_json, saved_at) VALUES (?, ?, ?) " +
          "ON CONFLICT(routine) DO UPDATE SET template_json = excluded.template_json, saved_at = excluded.saved_at",
      )
      .run(routine, json, at);
  }

  traceStart(row: { id: string; groupJid: string; startedAt: number; file: string }): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO group_assistant_runs (trace_id, chat_jid, started_at, file) VALUES (?, ?, ?, ?)",
      )
      .run(row.id, row.groupJid.toLowerCase(), row.startedAt, row.file);
  }

  traceEnd(id: string, endedAt: number, outcome: string, tools: number): void {
    this.db
      .prepare("UPDATE group_assistant_runs SET ended_at = ?, outcome = ?, tools = ? WHERE trace_id = ?")
      .run(endedAt, outcome, tools, id);
  }

  traceList(sinceMs: number, limit: number): TraceIndexEntry[] {
    const rows = this.db
      .prepare(
        "SELECT trace_id, chat_jid, started_at, ended_at, outcome, tools, file FROM group_assistant_runs WHERE started_at >= ? ORDER BY started_at DESC LIMIT ?",
      )
      .all(sinceMs, limit);
    return rows.map((r) => ({
      id: String(r.trace_id),
      groupJid: String(r.chat_jid),
      startedAt: Number(r.started_at),
      endedAt: r.ended_at === null ? null : Number(r.ended_at),
      outcome: r.outcome === null ? null : String(r.outcome),
      tools: Number(r.tools),
      file: String(r.file),
    }));
  }

  traceForget(olderThan: number): void {
    this.db.prepare("DELETE FROM group_assistant_runs WHERE started_at < ?").run(olderThan);
  }

  prune(olderThan: number): void {
    this.db.prepare("DELETE FROM group_assistant_seen WHERE at < ?").run(olderThan);
    this.db.prepare("DELETE FROM group_assistant_replies WHERE at < ?").run(olderThan);
    this.db.prepare("DELETE FROM group_assistant_photos WHERE at < ?").run(olderThan);
  }
}
