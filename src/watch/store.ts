/**
 * Watch store on top of `agent.sqlite`: jobs, targets, open bursts, outcomes, cursor and creation proposals.
 * Everything the engine needs to come back up on its own after the daemon or the Mac restarts.
 */
import { randomBytes } from "node:crypto";
import type { SqlDatabase } from "../core/sql.js";
import { WaError } from "../core/types.js";
import { ensureTeamsSourceSchema, ensureWatchSchema } from "./schema.js";
import {
  TEAMS_SOURCE_NOTICES,
  type TeamsInboundEvent,
  type TeamsSourceNotice,
  type TeamsSourceStore,
} from "./teams/contract.js";
import {
  type ActiveWindow,
  type ChatBurst,
  DEFAULT_CONTEXT,
  DEFAULT_TRIGGER_CONFIG,
  type FireOutcome,
  type GroupMode,
  type TriggerConfig,
  WATCH_ACTIONS,
  WATCH_TRIGGERS,
  type WatchAction,
  type WatchContextSpec,
  type WatchCreator,
  type WatchFire,
  type WatchJob,
  type WatchSpec,
  type WatchState,
  type WatchTarget,
  type WatchTargetKind,
  type WatchTrigger,
} from "./types.js";

type Row = Record<string, unknown>;

/** Seen Teams events are forgotten after this (the Teams CLI does not repeat an event that old). */
const SOURCE_EVENT_TTL_MS = 14 * 24 * 3_600_000;
const CURSOR_KEY = "cursor";
/** When the account's last batch was applied (epoch ms) and how many new events the account has brought. */
const CURSOR_AT_KEY = "cursor_at";
const EVENTS_SEEN_KEY = "events_seen";
const noticeKey = (notice: TeamsSourceNotice): string => `notice:${notice}`;

/** Outcomes that count toward the hourly and daily limits (what actually called the owner). */
const COUNTED_OUTCOMES = ["notified", "suggested", "suggest_fallback", "summarized"] as const;

export function normalizeWatchName(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036F]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function newId(prefix: string): string {
  return `${prefix}_${randomBytes(6).toString("hex")}`;
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || raw === "") return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function jobFrom(r: Row): WatchJob {
  return {
    id: String(r.id),
    name: String(r.name),
    state: String(r.state) as WatchState,
    trigger: oneOf(WATCH_TRIGGERS, r.trigger_kind, "inbound_quiet"),
    triggerConfig: { ...DEFAULT_TRIGGER_CONFIG, ...parseJson<Partial<TriggerConfig>>(r.trigger_json, {}) },
    action: oneOf(WATCH_ACTIONS, r.action_kind, "notify") as WatchAction,
    debounceSec: Number(r.debounce_sec),
    ownerGraceSec: Number(r.owner_grace_sec),
    activeWindow: parseJson<ActiveWindow | null>(r.active_window_json, null),
    instructions: String(r.instructions ?? ""),
    context: { ...DEFAULT_CONTEXT, ...parseJson<Partial<WatchContextSpec>>(r.context_json, {}) },
    maxPerHour: Number(r.max_per_hour),
    maxPerDay: Number(r.max_per_day),
    consecutiveFailures: Number(r.consecutive_failures),
    pausedReason: r.paused_reason === null || r.paused_reason === undefined ? null : String(r.paused_reason),
    createdBy: String(r.created_by) as WatchCreator,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

function oneOf<T extends string>(values: readonly T[], raw: unknown, fallback: T): T {
  return (values as readonly string[]).includes(String(raw)) ? (String(raw) as T) : fallback;
}

function groupModeOf(kind: WatchTargetKind, raw: unknown): GroupMode {
  return kind === "group" && String(raw) === "mentions" ? "mentions" : "all";
}

function targetFrom(r: Row): WatchTarget {
  const kind = String(r.kind) as WatchTargetKind;
  return {
    jobId: String(r.job_id),
    chatJid: String(r.chat_jid),
    label: String(r.label),
    kind,
    groupMode: groupModeOf(kind, r.group_mode),
    confirmedAt: Number(r.confirmed_at),
  };
}

/** Group mode of a new target: the requested one, or `mentions` for a group (less noise) and `all` for a person. */
export function targetGroupMode(t: { kind: WatchTargetKind; groupMode?: GroupMode }): GroupMode {
  return t.kind === "group" ? (t.groupMode ?? "mentions") : "all";
}

/** Fields a watch edit can change. Name and creator do not change. */
export interface WatchPatch {
  trigger?: WatchTrigger;
  triggerConfig?: TriggerConfig;
  action?: WatchAction;
  debounceSec?: number;
  ownerGraceSec?: number;
  activeWindow?: ActiveWindow | null;
  instructions?: string;
  context?: WatchContextSpec;
  maxPerHour?: number;
  maxPerDay?: number;
}

const PATCH_COLUMNS: Record<keyof WatchPatch, string> = {
  trigger: "trigger_kind",
  triggerConfig: "trigger_json",
  action: "action_kind",
  debounceSec: "debounce_sec",
  ownerGraceSec: "owner_grace_sec",
  activeWindow: "active_window_json",
  instructions: "instructions",
  context: "context_json",
  maxPerHour: "max_per_hour",
  maxPerDay: "max_per_day",
};

function patchValue(key: keyof WatchPatch, value: unknown): string | number | null {
  if (key === "activeWindow") return value ? JSON.stringify(value) : null;
  if (key === "triggerConfig" || key === "context") return JSON.stringify(value);
  return value as string | number;
}

function burstFrom(r: Row): ChatBurst {
  return {
    jobId: String(r.job_id),
    chatJid: String(r.chat_jid),
    firstSeq: Number(r.first_seq),
    lastSeq: Number(r.last_seq),
    firstAt: Number(r.first_at),
    lastAt: Number(r.last_at),
    count: Number(r.count),
    dueAt: Number(r.due_at),
    deferred: Number(r.deferred) === 1,
  };
}

function fireFrom(r: Row): WatchFire {
  return {
    id: String(r.id),
    jobId: String(r.job_id),
    chatJid: String(r.chat_jid),
    fromSeq: Number(r.from_seq),
    toSeq: Number(r.to_seq),
    decidedAt: Number(r.decided_at),
    outcome: String(r.outcome) as FireOutcome,
    runId: r.run_id === null || r.run_id === undefined ? null : String(r.run_id),
  };
}

export interface ProposalRow {
  id: string;
  createdAt: number;
  expiresAt: number;
  state: "pending" | "confirmed" | "cancelled" | "expired";
  runId: string | null;
  specJson: string;
}

export class SqliteWatchStore implements TeamsSourceStore {
  /** `readOnly`: does not ensure tables (database opened read-only, as in `wa doctor`). */
  constructor(
    private readonly db: SqlDatabase,
    options: { readOnly?: boolean } = {},
  ) {
    if (options.readOnly) return;
    ensureWatchSchema(db);
    ensureTeamsSourceSchema(db);
  }

  // ---- jobs -----------------------------------------------------------------------------------

  createJob(spec: WatchSpec, createdBy: WatchCreator, now: number): WatchJob {
    const id = newId("wch");
    const nameNorm = normalizeWatchName(spec.name);
    if (nameNorm === "") throw new WaError("INVALID_INPUT", "the watch needs a name");
    if (this.findByName(spec.name)) {
      throw new WaError("INVALID_INPUT", `a watch named "${spec.name}" already exists`, {
        reason: "name_taken",
      });
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `INSERT INTO watch_jobs (id, name, name_norm, state, trigger_kind, trigger_json, action_kind,
             debounce_sec, owner_grace_sec, active_window_json, instructions, context_json, max_per_hour,
             max_per_day, created_by, created_at, updated_at)
           VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          spec.name,
          nameNorm,
          spec.trigger ?? "inbound_quiet",
          JSON.stringify({ ...DEFAULT_TRIGGER_CONFIG, ...spec.triggerConfig }),
          spec.action,
          spec.debounceSec,
          spec.ownerGraceSec,
          spec.activeWindow ? JSON.stringify(spec.activeWindow) : null,
          spec.instructions,
          JSON.stringify(spec.context),
          spec.maxPerHour,
          spec.maxPerDay,
          createdBy,
          now,
          now,
        );
      this.insertTargets(id, spec.targets, now);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.getJob(id) as WatchJob;
  }

  private insertTargets(jobId: string, targets: WatchSpec["targets"], now: number): void {
    const insert = this.db.prepare(
      "INSERT INTO watch_targets (job_id, chat_jid, label, kind, confirmed_at, group_mode) VALUES (?, ?, ?, ?, ?, ?)",
    );
    for (const t of targets) insert.run(jobId, t.chatJid, t.label, t.kind, now, targetGroupMode(t));
  }

  /** Edits a watch (rule, action, hours, sources) and, if given, replaces the targets; all in one transaction. */
  updateJob(id: string, patch: WatchPatch, targets: WatchSpec["targets"] | null, now: number): WatchJob {
    const keys = (Object.keys(patch) as (keyof WatchPatch)[]).filter((k) => patch[k] !== undefined);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (keys.length > 0) {
        const sets = keys.map((k) => `${PATCH_COLUMNS[k]} = ?`).join(", ");
        this.db
          .prepare(`UPDATE watch_jobs SET ${sets}, updated_at = ? WHERE id = ?`)
          .run(...keys.map((k) => patchValue(k, patch[k])), now, id);
      }
      if (targets) {
        const keep = new Set(targets.map((t) => t.chatJid));
        for (const old of this.targets(id)) {
          if (!keep.has(old.chatJid)) this.clearBurst(id, old.chatJid);
        }
        // Keeps the confirmation date of the targets that remain.
        const confirmed = new Map(this.targets(id).map((t) => [t.chatJid, t.confirmedAt]));
        this.db.prepare("DELETE FROM watch_targets WHERE job_id = ?").run(id);
        const insert = this.db.prepare(
          "INSERT INTO watch_targets (job_id, chat_jid, label, kind, confirmed_at, group_mode) VALUES (?, ?, ?, ?, ?, ?)",
        );
        for (const t of targets) {
          insert.run(id, t.chatJid, t.label, t.kind, confirmed.get(t.chatJid) ?? now, targetGroupMode(t));
        }
      }
      // The rule changed: open bursts restart with the new rule; the engine recomputes the next digest, keeping
      // `last_at` (the next digest covers everything since the previous one).
      this.db.prepare("DELETE FROM watch_bursts WHERE job_id = ?").run(id);
      this.db.prepare("UPDATE watch_schedule SET next_at = NULL WHERE job_id = ?").run(id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.getJob(id) as WatchJob;
  }

  getJob(id: string): WatchJob | null {
    const row = this.db.prepare("SELECT * FROM watch_jobs WHERE id = ?").get(id) as Row | undefined;
    return row ? jobFrom(row) : null;
  }

  findByName(name: string): WatchJob | null {
    const row = this.db
      .prepare("SELECT * FROM watch_jobs WHERE name_norm = ? AND state != 'deleted'")
      .get(normalizeWatchName(name)) as Row | undefined;
    return row ? jobFrom(row) : null;
  }

  /** By id or name (the owner speaks in names). */
  resolveJob(ref: string): WatchJob | null {
    return this.getJob(ref) ?? this.findByName(ref);
  }

  listJobs(includeDeleted = false): WatchJob[] {
    const rows = this.db
      .prepare(
        includeDeleted
          ? "SELECT * FROM watch_jobs ORDER BY created_at"
          : "SELECT * FROM watch_jobs WHERE state != 'deleted' ORDER BY created_at",
      )
      .all() as Row[];
    return rows.map(jobFrom);
  }

  setState(id: string, state: WatchState, reason: string | null, now: number): void {
    this.db
      .prepare("UPDATE watch_jobs SET state = ?, paused_reason = ?, updated_at = ? WHERE id = ?")
      .run(state, state === "paused" ? reason : null, now, id);
    if (state !== "active") this.db.prepare("DELETE FROM watch_bursts WHERE job_id = ?").run(id);
    if (state === "active") {
      this.db.prepare("UPDATE watch_jobs SET consecutive_failures = 0 WHERE id = ?").run(id);
    }
  }

  /** Counts one consecutive failure; returns the total. */
  recordFailure(id: string): number {
    this.db
      .prepare("UPDATE watch_jobs SET consecutive_failures = consecutive_failures + 1 WHERE id = ?")
      .run(id);
    return this.getJob(id)?.consecutiveFailures ?? 0;
  }

  recordSuccess(id: string): void {
    this.db
      .prepare("UPDATE watch_jobs SET consecutive_failures = 0 WHERE id = ? AND consecutive_failures != 0")
      .run(id);
  }

  // ---- targets ----------------------------------------------------------------------------------

  targets(jobId: string): WatchTarget[] {
    return (
      this.db.prepare("SELECT * FROM watch_targets WHERE job_id = ? ORDER BY label").all(jobId) as Row[]
    ).map(targetFrom);
  }

  /** ACTIVE jobs watching this chat, with the target. */
  activeJobsForChat(chatJid: string): { job: WatchJob; target: WatchTarget }[] {
    const rows = this.db
      .prepare(
        `SELECT j.*, t.chat_jid AS t_chat, t.label AS t_label, t.kind AS t_kind, t.confirmed_at AS t_confirmed,
           t.group_mode AS t_group_mode
         FROM watch_targets t JOIN watch_jobs j ON j.id = t.job_id
         WHERE t.chat_jid = ? AND j.state = 'active'`,
      )
      .all(chatJid) as Row[];
    return rows.map((r) => ({
      job: jobFrom(r),
      target: {
        jobId: String(r.id),
        chatJid: String(r.t_chat),
        label: String(r.t_label),
        kind: String(r.t_kind) as WatchTargetKind,
        groupMode: groupModeOf(String(r.t_kind) as WatchTargetKind, r.t_group_mode),
        confirmedAt: Number(r.t_confirmed),
      },
    }));
  }

  target(jobId: string, chatJid: string): WatchTarget | null {
    const row = this.db
      .prepare("SELECT * FROM watch_targets WHERE job_id = ? AND chat_jid = ?")
      .get(jobId, chatJid) as Row | undefined;
    return row ? targetFrom(row) : null;
  }

  /** Any active job? (the engine only subscribes to events when there is work) */
  hasActiveJobs(): boolean {
    return this.db.prepare("SELECT 1 FROM watch_jobs WHERE state = 'active' LIMIT 1").get() !== undefined;
  }

  // ---- bursts --------------------------------------------------------------------------------

  burst(jobId: string, chatJid: string): ChatBurst | null {
    const row = this.db
      .prepare("SELECT * FROM watch_bursts WHERE job_id = ? AND chat_jid = ?")
      .get(jobId, chatJid) as Row | undefined;
    return row ? burstFrom(row) : null;
  }

  saveBurst(b: ChatBurst): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO watch_bursts (job_id, chat_jid, first_seq, last_seq, first_at, last_at, count,
           due_at, deferred) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        b.jobId,
        b.chatJid,
        b.firstSeq,
        b.lastSeq,
        b.firstAt,
        b.lastAt,
        b.count,
        b.dueAt,
        b.deferred ? 1 : 0,
      );
  }

  clearBurst(jobId: string, chatJid: string): void {
    this.db.prepare("DELETE FROM watch_bursts WHERE job_id = ? AND chat_jid = ?").run(jobId, chatJid);
  }

  dueBursts(now: number): ChatBurst[] {
    return (
      this.db.prepare("SELECT * FROM watch_bursts WHERE due_at <= ? ORDER BY due_at").all(now) as Row[]
    ).map(burstFrom);
  }

  /** The nearest due time: an open burst or a scheduled digest of an active watch. */
  nextDueAt(): number | null {
    const row = this.db
      .prepare(
        `SELECT MIN(due) AS due FROM (
           SELECT MIN(due_at) AS due FROM watch_bursts
           UNION ALL
           SELECT MIN(s.next_at) AS due FROM watch_schedule s JOIN watch_jobs j ON j.id = s.job_id
             WHERE j.state = 'active' AND s.next_at IS NOT NULL)`,
      )
      .get() as Row | undefined;
    return row?.due === null || row?.due === undefined ? null : Number(row.due);
  }

  // ---- scheduled -------------------------------------------------------------------

  schedule(jobId: string): { nextAt: number | null; lastAt: number | null } | null {
    const row = this.db.prepare("SELECT * FROM watch_schedule WHERE job_id = ?").get(jobId) as
      | Row
      | undefined;
    if (!row) return null;
    const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
    return { nextAt: num(row.next_at), lastAt: num(row.last_at) };
  }

  /** Creates the schedule row of a new watch (leaves an existing one alone). */
  initSchedule(jobId: string, nextAt: number | null, lastAt: number | null): void {
    this.db
      .prepare("INSERT OR IGNORE INTO watch_schedule (job_id, next_at, last_at) VALUES (?, ?, ?)")
      .run(jobId, nextAt, lastAt);
  }

  /** Sets the next digest of a row with no time (after an edit). */
  setScheduleNext(jobId: string, nextAt: number | null): void {
    this.db
      .prepare("UPDATE watch_schedule SET next_at = ? WHERE job_id = ? AND next_at IS NULL")
      .run(nextAt, jobId);
  }

  /**
   * Claims a due time: atomically swaps `next_at` from `expected` to `next`. `false` = another step (or a
   * restart) already claimed it, nothing to do. `lastAt` only advances when the digest will actually run.
   */
  claimSchedule(jobId: string, expected: number, next: number | null, lastAt: number | null): boolean {
    const changes = this.db
      .prepare(
        "UPDATE watch_schedule SET next_at = ?, last_at = COALESCE(?, last_at) WHERE job_id = ? AND next_at = ?",
      )
      .run(next, lastAt, jobId, expected).changes;
    return Number(changes) > 0;
  }

  dueSchedules(now: number): { jobId: string; nextAt: number; lastAt: number | null }[] {
    const rows = this.db
      .prepare(
        `SELECT s.* FROM watch_schedule s JOIN watch_jobs j ON j.id = s.job_id
         WHERE j.state = 'active' AND s.next_at IS NOT NULL AND s.next_at <= ? ORDER BY s.next_at`,
      )
      .all(now) as Row[];
    return rows.map((r) => ({
      jobId: String(r.job_id),
      nextAt: Number(r.next_at),
      lastAt: r.last_at === null || r.last_at === undefined ? null : Number(r.last_at),
    }));
  }

  /** Last notice that called the owner for this chat (minimum interval for a busy group). */
  lastCallAt(jobId: string, chatJid: string): number | null {
    const row = this.db
      .prepare(
        `SELECT MAX(decided_at) AS at FROM watch_fires WHERE job_id = ? AND chat_jid = ?
           AND outcome IN (${COUNTED_OUTCOMES.map(() => "?").join(", ")})`,
      )
      .get(jobId, chatJid, ...COUNTED_OUTCOMES) as Row | undefined;
    return row?.at === null || row?.at === undefined ? null : Number(row.at);
  }

  openBursts(jobId?: string): ChatBurst[] {
    const rows = (
      jobId
        ? this.db.prepare("SELECT * FROM watch_bursts WHERE job_id = ?").all(jobId)
        : this.db.prepare("SELECT * FROM watch_bursts").all()
    ) as Row[];
    return rows.map(burstFrom);
  }

  // ---- outcomes ------------------------------------------------------------------------------

  /**
   * Claims the outcome of a burst. `false` = this burst already had an outcome (restart mid-action, repeated
   * event): nothing is done again.
   */
  claimFire(entry: {
    jobId: string;
    chatJid: string;
    fromSeq: number;
    toSeq: number;
    outcome: FireOutcome;
    at: number;
  }): string | null {
    const id = newId("wfr");
    const changes = this.db
      .prepare(
        `INSERT OR IGNORE INTO watch_fires (id, job_id, chat_jid, from_seq, to_seq, decided_at, outcome)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, entry.jobId, entry.chatJid, entry.fromSeq, entry.toSeq, entry.at, entry.outcome).changes;
    return Number(changes) > 0 ? id : null;
  }

  finishFire(id: string, outcome: FireOutcome, runId: string | null = null): void {
    this.db
      .prepare("UPDATE watch_fires SET outcome = ?, run_id = COALESCE(?, run_id) WHERE id = ?")
      .run(outcome, runId, id);
  }

  /** Notices that called the owner since `since` (hourly and daily limits). */
  countCalls(jobId: string, since: number): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM watch_fires WHERE job_id = ? AND decided_at >= ?
           AND outcome IN (${COUNTED_OUTCOMES.map(() => "?").join(", ")})`,
      )
      .get(jobId, since, ...COUNTED_OUTCOMES) as Row;
    return Number(row.n);
  }

  countOutcome(jobId: string, outcome: FireOutcome, since: number): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM watch_fires WHERE job_id = ? AND outcome = ? AND decided_at >= ?")
      .get(jobId, outcome, since) as Row;
    return Number(row.n);
  }

  listFires(jobId: string | null, limit: number): WatchFire[] {
    const rows = (
      jobId
        ? this.db
            .prepare("SELECT * FROM watch_fires WHERE job_id = ? ORDER BY decided_at DESC LIMIT ?")
            .all(jobId, limit)
        : this.db.prepare("SELECT * FROM watch_fires ORDER BY decided_at DESC LIMIT ?").all(limit)
    ) as Row[];
    return rows.map(fireFrom);
  }

  lastFire(jobId: string): WatchFire | null {
    return this.listFires(jobId, 1)[0] ?? null;
  }

  /** `pending` outcomes left by a daemon that went down mid-action. */
  pendingFires(): WatchFire[] {
    return (this.db.prepare("SELECT * FROM watch_fires WHERE outcome = 'pending'").all() as Row[]).map(
      fireFrom,
    );
  }

  // ---- cursor ---------------------------------------------------------------------------------

  cursor(): number {
    const row = this.db.prepare("SELECT value FROM watch_meta WHERE key = 'cursor'").get() as Row | undefined;
    return row ? Number(row.value) : 0;
  }

  setCursor(seq: number): void {
    if (seq <= this.cursor()) return;
    this.db.prepare("INSERT OR REPLACE INTO watch_meta (key, value) VALUES ('cursor', ?)").run(String(seq));
  }

  // ---- Teams source -----------------------------------------------------------------

  private sourceState(account: string, key: string): string | null {
    const row = this.db
      .prepare("SELECT value FROM watch_source_state WHERE account = ? AND key = ?")
      .get(account, key) as Row | undefined;
    return row ? String(row.value) : null;
  }

  private setSourceState(account: string, key: string, value: string): void {
    this.db
      .prepare("INSERT OR REPLACE INTO watch_source_state (account, key, value) VALUES (?, ?, ?)")
      .run(account, key, value);
  }

  loadCursor(account: string): string | null {
    return this.sourceState(account, CURSOR_KEY);
  }

  clearCursor(account: string): void {
    this.db.prepare("DELETE FROM watch_source_state WHERE account = ? AND key = ?").run(account, CURSOR_KEY);
  }

  noticeGiven(account: string, notice: TeamsSourceNotice): boolean {
    return this.sourceState(account, noticeKey(notice)) !== null;
  }

  markNotice(account: string, notice: TeamsSourceNotice): void {
    this.setSourceState(account, noticeKey(notice), "1");
  }

  clearNotice(account: string, notice: TeamsSourceNotice): void {
    this.db
      .prepare("DELETE FROM watch_source_state WHERE account = ? AND key = ?")
      .run(account, noticeKey(notice));
  }

  /** Account snapshot for `wa doctor`: only time, count and notices given (never cursor, text or id). */
  teamsSourceInfo(account: string): {
    lastBatchAt: number | null;
    eventsSeen: number;
    notices: TeamsSourceNotice[];
  } {
    const at = this.sourceState(account, CURSOR_AT_KEY);
    return {
      lastBatchAt: at === null ? null : Number(at),
      eventsSeen: Number(this.sourceState(account, EVENTS_SEEN_KEY) ?? 0),
      notices: TEAMS_SOURCE_NOTICES.filter((n) => this.noticeGiven(account, n)),
    };
  }

  /**
   * Handles a Teams batch in a single transaction: forgets events seen more than 14 days ago, reserves the local
   * `seq` of each event by id (`null` = already seen, nothing to do), hands it to `apply` (which records bursts
   * and outcomes through this store's methods) and, last, saves the account cursor. Any failure undoes
   * everything, cursor included: the Teams CLI returns the same batch and nothing is lost. SAVEPOINT, so it also
   * works inside another transaction.
   */
  applyTeamsBatch(input: {
    account: string;
    cursor: string;
    now: number;
    events: readonly TeamsInboundEvent[];
    apply: (event: TeamsInboundEvent, seq: number | null) => void;
  }): void {
    this.db.exec("SAVEPOINT teams_batch");
    try {
      this.db
        .prepare("DELETE FROM watch_source_events WHERE seen_at < ?")
        .run(input.now - SOURCE_EVENT_TTL_MS);
      const reserve = this.db.prepare(
        "INSERT OR IGNORE INTO watch_source_events (event_id, seen_at) VALUES (?, ?)",
      );
      let fresh = 0;
      for (const event of input.events) {
        const result = reserve.run(event.id, input.now);
        const isNew = Number(result.changes) > 0;
        if (isNew) fresh++;
        input.apply(event, isNew ? Number(result.lastInsertRowid) : null);
      }
      this.setSourceState(input.account, CURSOR_KEY, input.cursor);
      this.setSourceState(input.account, CURSOR_AT_KEY, String(input.now));
      if (fresh > 0) {
        const seen = Number(this.sourceState(input.account, EVENTS_SEEN_KEY) ?? 0);
        this.setSourceState(input.account, EVENTS_SEEN_KEY, String(seen + fresh));
      }
      this.db.exec("RELEASE teams_batch");
    } catch (error) {
      this.db.exec("ROLLBACK TO teams_batch");
      this.db.exec("RELEASE teams_batch");
      throw error;
    }
  }

  // ---- proposals (creation through the chat) ---------------------------------------------------------

  createProposal(entry: { runId: string | null; specJson: string; now: number; ttlMs: number }): string {
    const id = newId("wpr");
    // One open proposal at a time: the new one replaces the previous one.
    this.db.prepare("UPDATE watch_proposals SET state = 'cancelled' WHERE state = 'pending'").run();
    this.db
      .prepare(
        "INSERT INTO watch_proposals (id, created_at, expires_at, state, run_id, spec_json) VALUES (?, ?, ?, 'pending', ?, ?)",
      )
      .run(id, entry.now, entry.now + entry.ttlMs, entry.runId, entry.specJson);
    return id;
  }

  pendingProposal(now: number): ProposalRow | null {
    this.db
      .prepare("UPDATE watch_proposals SET state = 'expired' WHERE state = 'pending' AND expires_at <= ?")
      .run(now);
    const row = this.db
      .prepare("SELECT * FROM watch_proposals WHERE state = 'pending' ORDER BY created_at DESC LIMIT 1")
      .get() as Row | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      createdAt: Number(row.created_at),
      expiresAt: Number(row.expires_at),
      state: "pending",
      runId: row.run_id === null ? null : String(row.run_id),
      specJson: String(row.spec_json),
    };
  }

  setProposalState(id: string, state: "confirmed" | "cancelled"): void {
    this.db.prepare("UPDATE watch_proposals SET state = ? WHERE id = ?").run(state, id);
  }
}
