/**
 * Port and implementations of the session index (`session_index`) and of the delegation registry (`delegations`).
 * The SQL schema is handed to whoever owns `agent.sqlite`, which assembles the migration list; the functions
 * here only use tables that already exist (`applySessionsSchema` is idempotent and useful for tests).
 */

import type { DelegationFailureClass, DelegationState, SessionSummary } from "../core/agent-ports.js";
import type { SqlDatabase } from "../core/sql.js";

export interface SessionIndexRecord extends SessionSummary {
  /** Absolute path of the `.jsonl`. */
  path: string;
  /** Hidden from listings (the assistant's own sessions). */
  hidden: boolean;
  indexedAt: number;
}

export interface SessionIndexStore {
  all(): SessionIndexRecord[];
  upsert(record: SessionIndexRecord): void;
  remove(sessionIds: readonly string[]): void;
}

export class MemorySessionIndexStore implements SessionIndexStore {
  private readonly rows = new Map<string, SessionIndexRecord>();
  all(): SessionIndexRecord[] {
    return [...this.rows.values()];
  }
  upsert(record: SessionIndexRecord): void {
    this.rows.set(record.sessionId, { ...record });
  }
  remove(sessionIds: readonly string[]): void {
    for (const id of sessionIds) this.rows.delete(id);
  }
}

/** SQL of the sessions migration (part of the `agent.sqlite` schema). */
export const SESSIONS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS session_index (
  session_id TEXT PRIMARY KEY, path TEXT NOT NULL, project_dir TEXT NOT NULL, cwd TEXT,
  title TEXT, ai_title TEXT, first_prompt TEXT, last_prompt TEXT, entrypoint TEXT,
  size_bytes INTEGER NOT NULL, mtime_ms INTEGER NOT NULL, kind TEXT NOT NULL, hidden INTEGER NOT NULL DEFAULT 0,
  indexed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_mtime ON session_index (mtime_ms DESC);
CREATE TABLE IF NOT EXISTS delegations (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL,
  target_session_id TEXT, mode TEXT NOT NULL, delegated TEXT NOT NULL,
  run_id TEXT, approval_id TEXT, started_at INTEGER NOT NULL, ended_at INTEGER, status TEXT NOT NULL, cost_usd REAL
);
`;

/** Applies the sessions schema (idempotent). The official migration list belongs to the `agent.sqlite` owner. */
export function applySessionsSchema(db: SqlDatabase): void {
  db.exec(SESSIONS_SCHEMA_SQL);
  ensureDelegationColumns(db);
  db.exec(SESSION_FLAGS_SQL);
  db.exec(SESSION_ARCHIVE_SQL);
}

/**
 * Extra `delegations` columns (same list as `BATCH1_COLUMNS.delegations` in the migration; the sessions module
 * does not import the assistant core, a test checks that the two are equal). Defensive: if the daemon creates
 * the table after the migration step, the columns still show up. Idempotent.
 */
export const DELEGATION_BATCH1_COLUMNS: readonly (readonly [string, string])[] = [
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
];

export const SESSION_FLAGS_SQL = `
CREATE TABLE IF NOT EXISTS session_flags (
  session_id TEXT PRIMARY KEY, notify_muted INTEGER NOT NULL DEFAULT 0, live_override_at INTEGER,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;
`;

/** Sessions the assistant removed from the list at the owner's request. The transcript stays on disk. */
export const SESSION_ARCHIVE_SQL = `
CREATE TABLE IF NOT EXISTS archived_sessions (
  session_id TEXT PRIMARY KEY, archived_at INTEGER NOT NULL, name TEXT
) WITHOUT ROWID;
`;

export function ensureDelegationColumns(db: SqlDatabase): void {
  const present = new Set(
    (db.prepare("PRAGMA table_info(delegations)").all() as { name: string }[]).map((r) => r.name),
  );
  for (const [name, definition] of DELEGATION_BATCH1_COLUMNS) {
    if (!present.has(name)) db.exec(`ALTER TABLE delegations ADD COLUMN ${name} ${definition}`);
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_delegations_idem ON delegations (idem_key, target_session_id)");
}

interface IndexRow {
  session_id: string;
  path: string;
  project_dir: string;
  cwd: string | null;
  title: string | null;
  ai_title: string | null;
  first_prompt: string | null;
  last_prompt: string | null;
  entrypoint: string | null;
  size_bytes: number;
  mtime_ms: number;
  kind: SessionSummary["kind"];
  hidden: number;
  indexed_at: number;
}

export class SqliteSessionIndexStore implements SessionIndexStore {
  constructor(private readonly db: SqlDatabase) {}

  all(): SessionIndexRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM session_index ORDER BY mtime_ms DESC")
      .all() as unknown as IndexRow[];
    return rows.map((r) => ({
      sessionId: r.session_id,
      path: r.path,
      projectDir: r.project_dir,
      cwd: r.cwd,
      title: r.title,
      aiTitle: r.ai_title,
      firstPrompt: r.first_prompt,
      lastPrompt: r.last_prompt,
      entrypoint: r.entrypoint,
      sizeBytes: r.size_bytes,
      mtimeMs: r.mtime_ms,
      kind: r.kind,
      hidden: r.hidden === 1,
      indexedAt: r.indexed_at,
    }));
  }

  upsert(r: SessionIndexRecord): void {
    this.db
      .prepare(
        `INSERT INTO session_index (session_id, path, project_dir, cwd, title, ai_title, first_prompt, last_prompt,
           entrypoint, size_bytes, mtime_ms, kind, hidden, indexed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET path=excluded.path, project_dir=excluded.project_dir, cwd=excluded.cwd,
           title=excluded.title, ai_title=excluded.ai_title, first_prompt=excluded.first_prompt,
           last_prompt=excluded.last_prompt, entrypoint=excluded.entrypoint, size_bytes=excluded.size_bytes,
           mtime_ms=excluded.mtime_ms, kind=excluded.kind, hidden=excluded.hidden, indexed_at=excluded.indexed_at`,
      )
      .run(
        r.sessionId,
        r.path,
        r.projectDir,
        r.cwd,
        r.title,
        r.aiTitle,
        r.firstPrompt,
        r.lastPrompt,
        r.entrypoint,
        r.sizeBytes,
        r.mtimeMs,
        r.kind,
        r.hidden ? 1 : 0,
        r.indexedAt,
      );
  }

  remove(sessionIds: readonly string[]): void {
    const stmt = this.db.prepare("DELETE FROM session_index WHERE session_id = ?");
    for (const id of sessionIds) stmt.run(id);
  }
}

// ---- delegations --------------------------------------------------------------

export interface DelegationRow {
  id: string;
  kind: "send" | "create";
  targetSessionId: string | null;
  mode: string;
  delegated: "readonly" | "approve-each" | "auto";
  runId: string;
  startedAt: number;
}
export interface DelegationLog {
  start(row: DelegationRow): void;
  finish(
    id: string,
    patch: { endedAt: number; status: "ok" | "error" | "cancelled"; costUsd: number | null },
  ): void;
}

export class NullDelegationLog implements DelegationLog {
  start(): void {}
  finish(): void {}
}

/** Full row of the state machine. The state lives in the `status` column. */
export interface DelegationEntry {
  id: string;
  kind: "send" | "create";
  targetSessionId: string | null;
  mode: string;
  delegated: "readonly" | "approve-each" | "auto";
  runId: string;
  state: DelegationState;
  failureClass: DelegationFailureClass | null;
  liveOverride: boolean;
  idemKey: string | null;
  pid: number | null;
  pidStarted: string | null;
  queuedAt: number | null;
  startedAt: number;
  endedAt: number | null;
  resultText: string | null;
  resultRelayedAt: number | null;
  costUsd: number | null;
  unlocked: boolean;
  unlockId: string | null;
  /** Delegation depth (owner = 1). */
  depth?: number;
}

export type DelegationPatch = Partial<Omit<DelegationEntry, "id">>;

/** Registry of asynchronous delegations: the only source of what the assistant may claim. */
export interface DelegationStore extends DelegationLog {
  insert(entry: DelegationEntry): void;
  update(id: string, patch: DelegationPatch): void;
  get(id: string): DelegationEntry | null;
  /** Most recent row with the key, queued at `sinceMs` or later. */
  findByIdem(idemKey: string, sinceMs: number): DelegationEntry | null;
  listByStates(states: readonly DelegationState[]): DelegationEntry[];
  /**
   * Ids of the sessions a `create` delegation opened (the registry of work sessions the assistant created for the
   * owner). Optional so older implementations keep working; absent = none.
   */
  createdSessionIds?(): string[];
}

export function isDelegationStore(value: unknown): value is DelegationStore {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as DelegationStore).insert === "function" &&
    typeof (value as DelegationStore).findByIdem === "function"
  );
}

export class MemoryDelegationStore implements DelegationStore {
  private readonly rows = new Map<string, DelegationEntry>();
  start(): void {}
  finish(): void {}
  insert(entry: DelegationEntry): void {
    this.rows.set(entry.id, { ...entry });
  }
  update(id: string, patch: DelegationPatch): void {
    const row = this.rows.get(id);
    if (row) this.rows.set(id, { ...row, ...patch });
  }
  get(id: string): DelegationEntry | null {
    const row = this.rows.get(id);
    return row ? { ...row } : null;
  }
  findByIdem(idemKey: string, sinceMs: number): DelegationEntry | null {
    let best: DelegationEntry | null = null;
    for (const row of this.rows.values()) {
      if (row.idemKey !== idemKey || (row.queuedAt ?? row.startedAt) < sinceMs) continue;
      if (!best || (row.queuedAt ?? row.startedAt) >= (best.queuedAt ?? best.startedAt)) best = row;
    }
    return best ? { ...best } : null;
  }
  listByStates(states: readonly DelegationState[]): DelegationEntry[] {
    return [...this.rows.values()].filter((r) => states.includes(r.state)).map((r) => ({ ...r }));
  }
  createdSessionIds(): string[] {
    const ids = new Set<string>();
    for (const r of this.rows.values())
      if (r.kind === "create" && r.targetSessionId) ids.add(r.targetSessionId);
    return [...ids];
  }
}

interface DelegationDbRow {
  id: string;
  kind: "send" | "create";
  target_session_id: string | null;
  mode: string;
  delegated: "readonly" | "approve-each" | "auto";
  run_id: string | null;
  status: string;
  failure_class: string | null;
  live_override: number | null;
  idem_key: string | null;
  pid: number | null;
  pid_started: string | null;
  queued_at: number | null;
  started_at: number;
  ended_at: number | null;
  result_text: string | null;
  result_relayed_at: number | null;
  cost_usd: number | null;
  unlocked: number | null;
  unlock_id: string | null;
  depth: number | null;
}

/** Entry field to column (closed list: no column name comes from outside). */
const PATCH_COLUMNS: Record<keyof DelegationPatch, string> = {
  kind: "kind",
  targetSessionId: "target_session_id",
  mode: "mode",
  delegated: "delegated",
  runId: "run_id",
  state: "status",
  failureClass: "failure_class",
  liveOverride: "live_override",
  idemKey: "idem_key",
  pid: "pid",
  pidStarted: "pid_started",
  queuedAt: "queued_at",
  startedAt: "started_at",
  endedAt: "ended_at",
  resultText: "result_text",
  resultRelayedAt: "result_relayed_at",
  costUsd: "cost_usd",
  unlocked: "unlocked",
  unlockId: "unlock_id",
  depth: "depth",
};

function toDbValue(value: unknown): string | number | null {
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value === undefined || value === null) return null;
  return value as string | number;
}

function fromDbRow(r: DelegationDbRow): DelegationEntry {
  return {
    id: r.id,
    kind: r.kind,
    targetSessionId: r.target_session_id,
    mode: r.mode,
    delegated: r.delegated,
    runId: r.run_id ?? r.id,
    state: r.status as DelegationState,
    failureClass: r.failure_class as DelegationFailureClass | null,
    liveOverride: r.live_override === 1,
    idemKey: r.idem_key,
    pid: r.pid,
    pidStarted: r.pid_started,
    queuedAt: r.queued_at,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    resultText: r.result_text,
    resultRelayedAt: r.result_relayed_at,
    costUsd: r.cost_usd,
    unlocked: r.unlocked === 1,
    unlockId: r.unlock_id,
    depth: r.depth ?? 1,
  };
}

export class SqliteDelegationLog implements DelegationStore {
  constructor(private readonly db: SqlDatabase) {}

  // Synchronous path (`send`/`create` that wait for the end).
  start(row: DelegationRow): void {
    this.db
      .prepare(
        `INSERT INTO delegations (id, kind, target_session_id, mode, delegated, run_id, started_at, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'running')`,
      )
      .run(row.id, row.kind, row.targetSessionId, row.mode, row.delegated, row.runId, row.startedAt);
  }
  finish(
    id: string,
    patch: { endedAt: number; status: "ok" | "error" | "cancelled"; costUsd: number | null },
  ): void {
    this.db
      .prepare("UPDATE delegations SET ended_at = ?, status = ?, cost_usd = ? WHERE id = ?")
      .run(patch.endedAt, patch.status, patch.costUsd, id);
  }

  insert(e: DelegationEntry): void {
    this.db
      .prepare(
        `INSERT INTO delegations (id, kind, target_session_id, mode, delegated, run_id, started_at, status,
           failure_class, live_override, idem_key, pid, pid_started, queued_at, ended_at, result_text,
           result_relayed_at, cost_usd, unlocked, unlock_id, depth)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        e.id,
        e.kind,
        e.targetSessionId,
        e.mode,
        e.delegated,
        e.runId,
        e.startedAt,
        e.state,
        e.failureClass,
        e.liveOverride ? 1 : 0,
        e.idemKey,
        e.pid,
        e.pidStarted,
        e.queuedAt,
        e.endedAt,
        e.resultText,
        e.resultRelayedAt,
        e.costUsd,
        e.unlocked ? 1 : 0,
        e.unlockId,
        e.depth ?? 1,
      );
  }

  update(id: string, patch: DelegationPatch): void {
    const sets: string[] = [];
    const values: (string | number | null)[] = [];
    for (const key of Object.keys(patch) as (keyof DelegationPatch)[]) {
      const column = PATCH_COLUMNS[key];
      if (!column || patch[key] === undefined) continue;
      sets.push(`${column} = ?`);
      values.push(toDbValue(patch[key]));
    }
    if (sets.length === 0) return;
    this.db.prepare(`UPDATE delegations SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
  }

  get(id: string): DelegationEntry | null {
    const row = this.db.prepare("SELECT * FROM delegations WHERE id = ?").get(id) as unknown as
      | DelegationDbRow
      | undefined;
    return row ? fromDbRow(row) : null;
  }

  findByIdem(idemKey: string, sinceMs: number): DelegationEntry | null {
    const row = this.db
      .prepare(
        `SELECT * FROM delegations WHERE idem_key = ? AND COALESCE(queued_at, started_at) >= ?
         ORDER BY COALESCE(queued_at, started_at) DESC LIMIT 1`,
      )
      .get(idemKey, sinceMs) as unknown as DelegationDbRow | undefined;
    return row ? fromDbRow(row) : null;
  }

  listByStates(states: readonly DelegationState[]): DelegationEntry[] {
    if (states.length === 0) return [];
    const marks = states.map(() => "?").join(", ");
    const rows = this.db
      .prepare(`SELECT * FROM delegations WHERE status IN (${marks}) ORDER BY started_at`)
      .all(...states) as unknown as DelegationDbRow[];
    return rows.map(fromDbRow);
  }

  createdSessionIds(): string[] {
    const rows = this.db
      .prepare(
        "SELECT DISTINCT target_session_id AS id FROM delegations WHERE kind = 'create' AND target_session_id IS NOT NULL",
      )
      .all() as unknown as { id: string }[];
    return rows.map((r) => r.id);
  }
}

// ---- per-session flags (`session_flags`) -----------------------------------------

export interface SessionFlags {
  notifyMuted: boolean;
  /** Moment the owner said to continue even with the session open; `null` after the hand-back. */
  liveOverrideAt: number | null;
}

export interface SessionFlagsStore {
  get(sessionId: string): SessionFlags;
  setLiveOverride(sessionId: string, at: number | null, now: number): void;
  /** Session muted by the owner: no preamble and no notice token. */
  setNotifyMuted(sessionId: string, muted: boolean, now: number): void;
}

export class MemorySessionFlagsStore implements SessionFlagsStore {
  private readonly rows = new Map<string, SessionFlags>();
  get(sessionId: string): SessionFlags {
    return { ...(this.rows.get(sessionId) ?? { notifyMuted: false, liveOverrideAt: null }) };
  }
  setLiveOverride(sessionId: string, at: number | null, _now?: number): void {
    this.rows.set(sessionId, { ...this.get(sessionId), liveOverrideAt: at });
  }
  setNotifyMuted(sessionId: string, muted: boolean, _now?: number): void {
    this.rows.set(sessionId, { ...this.get(sessionId), notifyMuted: muted });
  }
}

export class SqliteSessionFlagsStore implements SessionFlagsStore {
  constructor(private readonly db: SqlDatabase) {}
  get(sessionId: string): SessionFlags {
    const row = this.db
      .prepare("SELECT notify_muted, live_override_at FROM session_flags WHERE session_id = ?")
      .get(sessionId) as unknown as { notify_muted: number; live_override_at: number | null } | undefined;
    return { notifyMuted: row?.notify_muted === 1, liveOverrideAt: row?.live_override_at ?? null };
  }
  setLiveOverride(sessionId: string, at: number | null, now: number): void {
    this.db
      .prepare(
        `INSERT INTO session_flags (session_id, live_override_at, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET live_override_at = excluded.live_override_at,
           updated_at = excluded.updated_at`,
      )
      .run(sessionId, at, now);
  }

  setNotifyMuted(sessionId: string, muted: boolean, now: number): void {
    this.db
      .prepare(
        `INSERT INTO session_flags (session_id, notify_muted, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET notify_muted = excluded.notify_muted,
           updated_at = excluded.updated_at`,
      )
      .run(sessionId, muted ? 1 : 0, now);
  }
}

// ---- archived sessions (`archived_sessions`) ----------------------------

export interface ArchivedSession {
  sessionId: string;
  archivedAt: number;
  name: string | null;
}

/** List of sessions removed from the assistant's list. Reversible: nothing on Claude's disk is touched. */
export interface SessionArchiveStore {
  has(sessionId: string): boolean;
  add(sessionId: string, name: string | null, now: number): void;
  /** Puts the session back on the list; `false` if it was not archived. */
  restore(sessionId: string): boolean;
  all(): ArchivedSession[];
}

export class MemorySessionArchiveStore implements SessionArchiveStore {
  private readonly rows = new Map<string, ArchivedSession>();
  has(sessionId: string): boolean {
    return this.rows.has(sessionId.toLowerCase());
  }
  add(sessionId: string, name: string | null, now: number): void {
    const id = sessionId.toLowerCase();
    this.rows.set(id, { sessionId: id, archivedAt: now, name });
  }
  restore(sessionId: string): boolean {
    return this.rows.delete(sessionId.toLowerCase());
  }
  all(): ArchivedSession[] {
    return [...this.rows.values()];
  }
}

export class SqliteSessionArchiveStore implements SessionArchiveStore {
  constructor(private readonly db: SqlDatabase) {}
  has(sessionId: string): boolean {
    return (
      this.db
        .prepare("SELECT 1 AS x FROM archived_sessions WHERE session_id = ?")
        .get(sessionId.toLowerCase()) !== undefined
    );
  }
  add(sessionId: string, name: string | null, now: number): void {
    this.db
      .prepare(
        `INSERT INTO archived_sessions (session_id, archived_at, name) VALUES (?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET archived_at = excluded.archived_at, name = excluded.name`,
      )
      .run(sessionId.toLowerCase(), now, name);
  }
  restore(sessionId: string): boolean {
    const out = this.db
      .prepare("DELETE FROM archived_sessions WHERE session_id = ?")
      .run(sessionId.toLowerCase());
    return Number(out.changes) > 0;
  }
  all(): ArchivedSession[] {
    return (
      this.db.prepare("SELECT session_id, archived_at, name FROM archived_sessions").all() as unknown as {
        session_id: string;
        archived_at: number;
        name: string | null;
      }[]
    ).map((r) => ({ sessionId: r.session_id, archivedAt: r.archived_at, name: r.name }));
  }
}
