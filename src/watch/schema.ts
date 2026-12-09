/**
 * Watch tables in `agent.sqlite`. Additive, idempotent migration (`IF NOT EXISTS`), registered after the issue
 * journal in the `laterMigrations` list (the list only grows at the end). No message text.
 *
 * Teams source: `watch_source_events` (only the event id, which gives the local `seq`) and `watch_source_state`
 * (cursor and notice flags per account). Neither stores message text, author or topic.
 *
 * Version 2: new triggers and the `summarize` action change the `CHECK` constraints of `watch_jobs`, which SQLite
 * cannot alter in place; the table is rebuilt (create the new one, copy, swap) inside a SAVEPOINT, only when the
 * stored definition is still the old one. Targets gain `group_mode` (existing ones become `all`, the previous
 * behavior) and scheduled watches gain `watch_schedule`.
 */
import type { SqlDatabase } from "../core/sql.js";

export const WATCH_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS watch_jobs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  name_norm TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active', 'paused', 'deleted')),
  trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('inbound_quiet', 'keyword', 'unanswered', 'schedule')),
  trigger_json TEXT NOT NULL DEFAULT '{}',
  action_kind TEXT NOT NULL CHECK (action_kind IN ('notify', 'suggest_reply', 'summarize')),
  debounce_sec INTEGER NOT NULL,
  owner_grace_sec INTEGER NOT NULL,
  active_window_json TEXT,
  instructions TEXT NOT NULL DEFAULT '',
  context_json TEXT NOT NULL,
  max_per_hour INTEGER NOT NULL,
  max_per_day INTEGER NOT NULL,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  paused_reason TEXT,
  created_by TEXT NOT NULL CHECK (created_by IN ('owner_chat', 'owner_cli')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_watch_jobs_name ON watch_jobs (name_norm) WHERE state != 'deleted';
CREATE TABLE IF NOT EXISTS watch_targets (
  job_id TEXT NOT NULL, chat_jid TEXT NOT NULL, label TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('person', 'group')),
  confirmed_at INTEGER NOT NULL,
  group_mode TEXT NOT NULL DEFAULT 'all',
  PRIMARY KEY (job_id, chat_jid)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_watch_targets_chat ON watch_targets (chat_jid);
CREATE TABLE IF NOT EXISTS watch_bursts (
  job_id TEXT NOT NULL, chat_jid TEXT NOT NULL,
  first_seq INTEGER NOT NULL, last_seq INTEGER NOT NULL,
  first_at INTEGER NOT NULL, last_at INTEGER NOT NULL, count INTEGER NOT NULL,
  due_at INTEGER NOT NULL, deferred INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (job_id, chat_jid)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_watch_bursts_due ON watch_bursts (due_at);
CREATE TABLE IF NOT EXISTS watch_fires (
  id TEXT PRIMARY KEY, job_id TEXT NOT NULL, chat_jid TEXT NOT NULL,
  from_seq INTEGER NOT NULL, to_seq INTEGER NOT NULL, decided_at INTEGER NOT NULL,
  outcome TEXT NOT NULL, run_id TEXT,
  UNIQUE (job_id, chat_jid, to_seq)
);
CREATE INDEX IF NOT EXISTS idx_watch_fires_job ON watch_fires (job_id, decided_at);
CREATE TABLE IF NOT EXISTS watch_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS watch_proposals (
  id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'confirmed', 'cancelled', 'expired')),
  run_id TEXT, spec_json TEXT NOT NULL, card_message_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_watch_proposals_state ON watch_proposals (state, created_at);
CREATE TABLE IF NOT EXISTS watch_schedule (
  job_id TEXT PRIMARY KEY, next_at INTEGER, last_at INTEGER
) WITHOUT ROWID;
`;

/** Teams source: separate tables so the migration step stays additive and idempotent. */
export const WATCH_TEAMS_SOURCE_SQL = `
CREATE TABLE IF NOT EXISTS watch_source_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  seen_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_watch_source_events_seen ON watch_source_events (seen_at);
CREATE TABLE IF NOT EXISTS watch_source_state (
  account TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
  PRIMARY KEY (account, key)
) WITHOUT ROWID;
`;

const JOB_COLUMNS_V1 = [
  "id",
  "name",
  "name_norm",
  "state",
  "trigger_kind",
  "action_kind",
  "debounce_sec",
  "owner_grace_sec",
  "active_window_json",
  "instructions",
  "context_json",
  "max_per_hour",
  "max_per_day",
  "consecutive_failures",
  "paused_reason",
  "created_by",
  "created_at",
  "updated_at",
].join(", ");

function tableSql(db: SqlDatabase, name: string): string | null {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) as
    | { sql: string }
    | undefined;
  return row?.sql ?? null;
}

function hasColumn(db: SqlDatabase, table: string, column: string): boolean {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some(
    (c) => c.name === column,
  );
}

/** Moves version 1 tables to version 2. Idempotent: only acts on what is still in the old shape. */
function upgradeToV2(db: SqlDatabase): void {
  const jobs = tableSql(db, "watch_jobs");
  const oldJobs = jobs !== null && !jobs.includes("trigger_json");
  const oldTargets = tableSql(db, "watch_targets") !== null && !hasColumn(db, "watch_targets", "group_mode");
  if (!oldJobs && !oldTargets) return;
  db.exec("SAVEPOINT watch_v2");
  try {
    if (oldJobs) {
      db.exec("ALTER TABLE watch_jobs RENAME TO watch_jobs_v1");
      db.exec("DROP INDEX IF EXISTS idx_watch_jobs_name");
      db.exec(WATCH_SCHEMA_SQL);
      db.exec(`INSERT INTO watch_jobs (${JOB_COLUMNS_V1}) SELECT ${JOB_COLUMNS_V1} FROM watch_jobs_v1`);
      db.exec("DROP TABLE watch_jobs_v1");
    }
    if (oldTargets) db.exec("ALTER TABLE watch_targets ADD COLUMN group_mode TEXT NOT NULL DEFAULT 'all'");
    db.exec("RELEASE watch_v2");
  } catch (error) {
    db.exec("ROLLBACK TO watch_v2");
    db.exec("RELEASE watch_v2");
    throw error;
  }
}

/** Ensures the tables at the current version (new databases, version 1 databases, tests). Idempotent. */
export function ensureWatchSchema(db: SqlDatabase): void {
  upgradeToV2(db);
  db.exec(WATCH_SCHEMA_SQL);
}

/** Ensures the Teams source tables. Idempotent. */
export function ensureTeamsSourceSchema(db: SqlDatabase): void {
  db.exec(WATCH_TEAMS_SOURCE_SQL);
}

export const watchMigration = {
  name: "watch",
  up(db: SqlDatabase): void {
    ensureWatchSchema(db);
  },
};

/** Step 2, after `watchMigration` in `laterMigrations`. */
export const watchV2Migration = {
  name: "watch-v2",
  up(db: SqlDatabase): void {
    ensureWatchSchema(db);
  },
};

/** Step 3, after `watchV2Migration` in `laterMigrations`. */
export const watchTeamsMigration = {
  name: "watch-teams-source",
  up(db: SqlDatabase): void {
    ensureTeamsSourceSchema(db);
  },
};
