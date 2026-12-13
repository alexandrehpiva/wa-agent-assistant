/**
 * Migrations of `agent.sqlite`. The final list is assembled here: the core's own SQL (V1) plus the migrations
 * contributed by the modules (memory, sessions). The order is fixed and only grows at the end (forward-only):
 * memory is version 2, the extras come after it and the `batch1` step closes the list.
 */

import type { SqlDatabase } from "../../core/sql.js";
import { TOTP_STATE_SQL } from "../../core/totp-state.js";
import { memoryMigrations } from "../../memory/schema.js";
import { type Migration, rollbackQuietly } from "../../store/migrations.js";

export const AGENT_SCHEMA_V1 = `
CREATE TABLE agent_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  paused INTEGER NOT NULL DEFAULT 0, paused_reason TEXT, paused_at INTEGER,
  last_seq INTEGER NOT NULL DEFAULT 0,
  claude_session_id TEXT, session_started_at INTEGER, session_turns INTEGER NOT NULL DEFAULT 0,
  session_last_total_cost REAL NOT NULL DEFAULT 0,
  persona_version INTEGER NOT NULL DEFAULT 1, memory_hash_sent TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0, blocked_until INTEGER
);
INSERT INTO agent_state (id) VALUES (1);
CREATE TABLE agent_inbox (
  message_id TEXT NOT NULL, chat_jid TEXT NOT NULL, seq INTEGER NOT NULL,
  source TEXT NOT NULL, kind TEXT NOT NULL,
  msg_timestamp INTEGER NOT NULL, received_at INTEGER NOT NULL,
  status TEXT NOT NULL, reason TEXT, run_id TEXT, text_len INTEGER,
  PRIMARY KEY (chat_jid, message_id)
) WITHOUT ROWID;
CREATE INDEX idx_inbox_status ON agent_inbox (status, received_at);
CREATE TABLE agent_outbound (
  chat_jid TEXT NOT NULL, message_id TEXT NOT NULL, purpose TEXT NOT NULL,
  run_id TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (chat_jid, message_id)
) WITHOUT ROWID;
CREATE TABLE agent_runs (
  run_id TEXT PRIMARY KEY, trigger_kind TEXT NOT NULL, inbox_ids_json TEXT NOT NULL,
  started_at INTEGER NOT NULL, ended_at INTEGER, status TEXT NOT NULL,
  claude_session_id TEXT, model TEXT, num_turns INTEGER, cost_usd REAL, failure TEXT,
  pid INTEGER, pid_started TEXT, tainted INTEGER NOT NULL DEFAULT 0, delegated_session_id TEXT,
  token_hash TEXT
);
CREATE INDEX idx_runs_started ON agent_runs (started_at DESC);
CREATE TABLE agent_run_tools (
  run_id TEXT NOT NULL, n INTEGER NOT NULL, at INTEGER NOT NULL, tool_name TEXT NOT NULL,
  tier TEXT, decision TEXT NOT NULL,
  target TEXT, summary TEXT,
  PRIMARY KEY (run_id, n)
);
CREATE TABLE agent_approvals (
  id TEXT PRIMARY KEY, code_hash TEXT NOT NULL, run_id TEXT NOT NULL, tool_use_id TEXT NOT NULL,
  tool_name TEXT NOT NULL, input_hash TEXT NOT NULL, tier TEXT NOT NULL, summary TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, decided_at INTEGER,
  request_message_id TEXT, decided_by_message_id TEXT
);
CREATE INDEX idx_approvals_status ON agent_approvals (status, expires_at);
`;

/**
 * The `batch1` step: a single additive, idempotent step, always applied after the module migrations:
 * - approvals v2: columns of `agent_approvals` (exact input, taint, origin run), `approval_revivals` and
 *   `approval_preauth` (revival and single-use pre-authorization);
 * - asynchronous delegations: columns of `delegations` (the table comes from the sessions module; without it the
 *   step skips);
 * - `session_notifications` (with `question_message_id`) and `session_flags` (`notify_muted`, `live_override_at`);
 * - `unlocks` and `unlock_requests` (per-target bypass unlocks);
 * - `agent_totp_state` (counters and lockout only; never a code or a secret).
 * The `secret_scrubs` table lives in the main database.
 * Nothing is dropped, renamed or rewritten; running it again does not change the database.
 */
export const BATCH1_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS approval_revivals (
  ask_message_id TEXT PRIMARY KEY, approval_id TEXT NOT NULL, state TEXT NOT NULL,
  asked_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_revivals_approval ON approval_revivals (approval_id, state);
CREATE TABLE IF NOT EXISTS approval_preauth (
  id INTEGER PRIMARY KEY AUTOINCREMENT, approval_id TEXT NOT NULL, tool_name TEXT NOT NULL,
  input_hash TEXT NOT NULL, run_id TEXT NOT NULL, valid_until INTEGER NOT NULL, used_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_preauth_lookup ON approval_preauth (run_id, tool_name, input_hash);
CREATE TABLE IF NOT EXISTS session_notifications (
  id TEXT PRIMARY KEY, delegation_id TEXT NOT NULL, session_id TEXT NOT NULL, name TEXT, code TEXT,
  kind TEXT NOT NULL, source TEXT NOT NULL, text TEXT NOT NULL, text_sha256 TEXT NOT NULL,
  state TEXT NOT NULL, tainted INTEGER NOT NULL DEFAULT 1 CHECK (tainted = 1),
  assistant_run_id TEXT, depth INTEGER NOT NULL DEFAULT 1, question_message_id TEXT,
  received_at INTEGER NOT NULL,
  UNIQUE (delegation_id, kind, text_sha256)
);
CREATE INDEX IF NOT EXISTS idx_notifications_state ON session_notifications (state, received_at);
CREATE INDEX IF NOT EXISTS idx_notifications_question ON session_notifications (question_message_id);
CREATE TABLE IF NOT EXISTS session_flags (
  session_id TEXT PRIMARY KEY, notify_muted INTEGER NOT NULL DEFAULT 0, live_override_at INTEGER,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS archived_sessions (
  session_id TEXT PRIMARY KEY, archived_at INTEGER NOT NULL, name TEXT
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS unlocks (
  id TEXT PRIMARY KEY,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('session', 'routine', 'run_kind')),
  target_id TEXT NOT NULL, expires_at INTEGER, granted_at INTEGER NOT NULL,
  grant_channel TEXT NOT NULL CHECK (grant_channel IN ('cli', 'chat_totp')),
  inherit_children INTEGER NOT NULL DEFAULT 0 CHECK (inherit_children = 0),
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_unlocks_target ON unlocks (target_kind, target_id, revoked_at);
CREATE TABLE IF NOT EXISTS unlock_requests (
  id TEXT PRIMARY KEY, code TEXT NOT NULL,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('session', 'routine', 'run_kind')),
  target_id TEXT NOT NULL, requested_expires_sec INTEGER,
  state TEXT NOT NULL CHECK (state IN ('pending', 'granted', 'expired', 'cancelled')),
  requested_at INTEGER NOT NULL, valid_until INTEGER NOT NULL, requested_by_run_id TEXT,
  request_message_id TEXT, decided_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_unlock_requests_code ON unlock_requests (code) WHERE state = 'pending';
${TOTP_STATE_SQL}
`;

/** New columns per existing table: `[name, definition]`. The definition always has a default or accepts NULL. */
export const BATCH1_COLUMNS: Readonly<Record<string, readonly (readonly [string, string])[]>> = {
  agent_approvals: [
    ["input_json", "TEXT"],
    ["tainted", "INTEGER NOT NULL DEFAULT 0"],
    ["origin_run_id", "TEXT"],
    ["pinned_json", "TEXT"],
  ],
  delegations: [
    ["idem_key", "TEXT"],
    ["pid", "INTEGER"],
    ["pid_started", "TEXT"],
    ["queued_at", "INTEGER"],
    ["result_text", "TEXT"],
    ["result_relayed_at", "INTEGER"],
    ["failure_class", "TEXT"],
    ["live_override", "INTEGER NOT NULL DEFAULT 0"],
    ["unlocked", "INTEGER NOT NULL DEFAULT 0"],
    ["unlock_id", "TEXT"],
    ["depth", "INTEGER NOT NULL DEFAULT 1"],
  ],
  agent_backend_state: [["block_identity", "TEXT"]],
};

function tableExists(db: SqlDatabase, table: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;
}

function columnNames(db: SqlDatabase, table: string): Set<string> {
  // `table` comes from `BATCH1_COLUMNS` (a code constant), never from external input.
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return new Set(rows.map((row) => row.name));
}

/**
 * Ensures the `batch1` columns exist (idempotent). Runs in the `batch1` step AND on every database open: a column
 * added to `BATCH1_COLUMNS` after the step already ran (the case of `pinned_json`) would never be created by the
 * versioned migration alone, and every query using it would fail silently.
 */
export function ensureBatch1Columns(db: SqlDatabase): void {
  for (const [table, columns] of Object.entries(BATCH1_COLUMNS)) {
    if (!tableExists(db, table)) continue;
    const present = columnNames(db, table);
    for (const [name, definition] of columns) {
      if (!present.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
    }
  }
}

/** Applies the `batch1` step (idempotent). `agent_approvals` belongs to the core; `delegations` only exists with the sessions module. */
export function applyBatch1Schema(db: SqlDatabase): void {
  ensureBatch1Columns(db);
  db.exec(BATCH1_TABLES_SQL);
  if (tableExists(db, "delegations")) {
    db.exec("CREATE INDEX IF NOT EXISTS idx_delegations_idem ON delegations (idem_key, target_session_id)");
  }
}

/**
 * State of each account in the assistant's queue, keyed by the account identity (`account`: the resolved folder, or
 * the label of `~/.claude`), never by the queue id, which the owner can rename or reuse. `blocked_until` with
 * `block_reason` is the block (usage limit until the time it comes back; a limit with no reset time or a missing
 * login, until the next check) and `blocked_at` is when it was recorded; `block_identity` is the real account (the 6-hex
 * `accountHash`) that was behind the folder when it was recorded (`NULL` = unknown), so a block recorded for one
 * account is not read as another's after the account manager hot-swaps the `~/.claude` slot; `last_answered_at` is when the account last
 * answered the main conversation; `backend_id` is the last id under which the account appeared in the queue (only to
 * tell the owner).
 *
 * `agent_backend_sessions` records which account opened each `claude` conversation: only it can resume it with
 * `--resume`.
 */
export const BACKEND_STATE_SQL = `
CREATE TABLE IF NOT EXISTS agent_backend_state (
  account TEXT PRIMARY KEY,
  backend_id TEXT NOT NULL,
  blocked_until INTEGER,
  block_reason TEXT CHECK (block_reason IS NULL OR block_reason IN ('usage_limit','usage_limit_no_reset','needs_login')),
  blocked_at INTEGER,
  block_identity TEXT,
  last_answered_at INTEGER,
  last_failure TEXT,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS agent_backend_sessions (
  session_id TEXT PRIMARY KEY,
  account TEXT NOT NULL,
  recorded_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_backend_sessions_recorded ON agent_backend_sessions (recorded_at);
`;

/**
 * Creates the account tables on every open (idempotent), like `main_sessions`: outside the versioned list, so the
 * version of module migrations already applied to existing databases does not shift. When first created, the current
 * main conversation is assigned to the `~/.claude` account (before the queue there was no other). With the schema
 * already complete, it does not ask for the write lock: another process writing does not block boot. Otherwise,
 * everything runs in a `BEGIN IMMEDIATE` transaction that re-checks under the lock: two processes opening the database
 * at the same time do not seed twice nor see a half-created table.
 */
export function ensureBackendStateTables(db: SqlDatabase, seed: { homeAccount: string; now: number }): void {
  if (backendStateTablesComplete(db)) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    const existed =
      db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_backend_sessions'")
        .get() !== undefined;
    if (!backendStateTablesComplete(db)) db.exec(BACKEND_STATE_SQL);
    if (!existed) {
      db.prepare(
        `INSERT OR IGNORE INTO agent_backend_sessions (session_id, account, recorded_at)
         SELECT claude_session_id, ?, ? FROM agent_state WHERE id = 1 AND claude_session_id IS NOT NULL`,
      ).run(seed.homeAccount, seed.now);
    }
    db.exec("COMMIT");
  } catch (error) {
    rollbackQuietly(db);
    throw error;
  }
}

const BACKEND_STATE_OBJECTS = [
  "agent_backend_state",
  "agent_backend_sessions",
  "idx_backend_sessions_recorded",
];

function backendStateTablesComplete(db: SqlDatabase): boolean {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN (${BACKEND_STATE_OBJECTS.map(() => "?").join(", ")})`,
    )
    .get(...BACKEND_STATE_OBJECTS) as { n: number };
  return row.n === BACKEND_STATE_OBJECTS.length;
}

/**
 * Adds `agent_runs.panel_write_calls` (the number of panel write or control tools the turn called, for the duty
 * measurement of ADR 0007). Idempotent: it runs as a migration at the end of `laterMigrations` (the numbered step an
 * existing database goes through, inside the transaction of `runMigrations`, so a failure leaves nothing half done) and
 * on every open, so a database opened without that list (tests) has the column too. Existing rows read 0.
 */
export function ensurePanelWriteCallsColumn(db: SqlDatabase): void {
  if (!tableExists(db, "agent_runs")) return;
  if (columnNames(db, "agent_runs").has("panel_write_calls")) return;
  db.exec("ALTER TABLE agent_runs ADD COLUMN panel_write_calls INTEGER NOT NULL DEFAULT 0");
}

/** Step of `laterMigrations`, after the Teams reply store (the list only grows at the end). */
export const panelWriteCallsMigration: ModuleMigration = {
  name: "panel-write-calls",
  up: ensurePanelWriteCallsColumn,
};

/** A step contributed by a module (memory, sessions): same shape as `MemoryMigration`. */
export interface ModuleMigration {
  name: string;
  up(db: SqlDatabase): void;
}

/**
 * Final list of migrations: the core's V1, memory's V2, the extras (sessions etc.) and, last, the `batch1` step.
 * `extra` is a parameter so the core does not depend on modules that are not wired in (the runtime passes the
 * sessions ones).
 */
export function buildAgentMigrations(
  extra: readonly ModuleMigration[] = [],
  /**
   * Migrations of new modules, after `batch1`. A new module NEVER goes into `extra`: that would shift the version
   * of `batch1` and an already migrated database would skip the step (the list only grows at the end).
   */
  later: readonly ModuleMigration[] = [],
): readonly Migration[] {
  const steps: ModuleMigration[] = [
    { name: "agent-v1", up: (db) => db.exec(AGENT_SCHEMA_V1) },
    ...memoryMigrations(),
    ...extra,
    { name: "batch1", up: applyBatch1Schema },
    ...later,
  ];
  return steps.map((step, index) => ({ version: index + 1, up: step.up }));
}
