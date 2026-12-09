/**
 * Assistant problem diary: only counters per (kind, tool, tier, hour). It NEVER stores message text, tool input,
 * summaries or error messages: the API has nowhere to receive them (the only free text is the tool name,
 * validated by a strict pattern; anything else becomes `unknown`).
 * It lets the assistant propose improvements from patterns ("the owner denied wa_send_text 5 times"), not
 * to remember conversations.
 */
import type { SqlDatabase } from "../core/sql.js";

export const DIARY_KINDS = [
  "approval_denied",
  "approval_expired",
  "approval_orphaned",
  "tool_error",
  "access_denied",
  "owner_correction",
  "session_error",
  "launch_error",
] as const;
export type DiaryKind = (typeof DIARY_KINDS)[number];
export const DIARY_TIERS = ["T0", "T1", "T2", "T3"] as const;
export type DiaryTier = (typeof DIARY_TIERS)[number];

export const DIARY_BUCKET_MS = 3_600_000;
export const DEFAULT_DIARY_RETENTION_MS = 30 * 24 * 3_600_000;
export const UNKNOWN_TOOL = "unknown";
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_.:-]{1,80}$/;

export interface DiaryEvent {
  kind: DiaryKind;
  toolName?: string | null;
  tier?: DiaryTier | null;
  /** Epoch ms of the event. */
  at: number;
}

export interface DiaryRow {
  kind: DiaryKind;
  toolName: string | null;
  tier: DiaryTier | null;
  count: number;
  firstSeenMs: number;
  lastSeenMs: number;
}

export interface DiaryStore {
  record(event: DiaryEvent): void;
  /** Aggregated rows with activity since `sinceMs` (one-hour granularity). */
  aggregate(sinceMs: number): DiaryRow[];
  /** Deletes the buckets older than `beforeMs`; returns how many rows were removed. */
  prune(beforeMs: number): number;
}

interface Normalized {
  kind: DiaryKind;
  tool: string;
  tier: string;
  bucket: number;
  at: number;
}

function normalize(event: DiaryEvent): Normalized | null {
  if (!(DIARY_KINDS as readonly string[]).includes(event.kind)) return null;
  const tool = event.toolName ?? "";
  const tier = event.tier ?? "";
  return {
    kind: event.kind,
    tool: tool === "" ? "" : TOOL_NAME_PATTERN.test(tool) ? tool : UNKNOWN_TOOL,
    tier: (DIARY_TIERS as readonly string[]).includes(tier) ? tier : "",
    bucket: Math.floor(event.at / DIARY_BUCKET_MS) * DIARY_BUCKET_MS,
    at: event.at,
  };
}

function toRow(
  kind: string,
  tool: string,
  tier: string,
  count: number,
  first: number,
  last: number,
): DiaryRow {
  return {
    kind: kind as DiaryKind,
    toolName: tool === "" ? null : tool,
    tier: tier === "" ? null : (tier as DiaryTier),
    count,
    firstSeenMs: first,
    lastSeenMs: last,
  };
}

interface Bucket {
  count: number;
  first: number;
  last: number;
}

function mergeRows(rows: Iterable<[string, string, string, Bucket]>): DiaryRow[] {
  const merged = new Map<string, DiaryRow>();
  for (const [kind, tool, tier, b] of rows) {
    const key = `${kind}|${tool}|${tier}`;
    const prev = merged.get(key);
    if (prev === undefined) merged.set(key, toRow(kind, tool, tier, b.count, b.first, b.last));
    else {
      prev.count += b.count;
      prev.firstSeenMs = Math.min(prev.firstSeenMs, b.first);
      prev.lastSeenMs = Math.max(prev.lastSeenMs, b.last);
    }
  }
  return [...merged.values()];
}

export class MemoryDiaryStore implements DiaryStore {
  private readonly buckets = new Map<string, { n: Normalized; b: Bucket }>();

  record(event: DiaryEvent): void {
    const n = normalize(event);
    if (n === null) return;
    const key = `${n.kind}|${n.tool}|${n.tier}|${n.bucket}`;
    const cur = this.buckets.get(key);
    if (cur === undefined) this.buckets.set(key, { n, b: { count: 1, first: n.at, last: n.at } });
    else {
      cur.b.count++;
      cur.b.first = Math.min(cur.b.first, n.at);
      cur.b.last = Math.max(cur.b.last, n.at);
    }
  }

  aggregate(sinceMs: number): DiaryRow[] {
    const live = [...this.buckets.values()].filter(({ n }) => n.bucket + DIARY_BUCKET_MS > sinceMs);
    return mergeRows(live.map(({ n, b }) => [n.kind, n.tool, n.tier, b]));
  }

  prune(beforeMs: number): number {
    let removed = 0;
    for (const [key, { n }] of this.buckets) {
      if (n.bucket < beforeMs) {
        this.buckets.delete(key);
        removed++;
      }
    }
    return removed;
  }
}

/** Migration step (same shape as `ModuleMigration`): the integrator puts it in `later`. */
export const DIARY_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS agent_problem_diary (
  kind TEXT NOT NULL,
  tool_name TEXT NOT NULL DEFAULT '',
  tier TEXT NOT NULL DEFAULT '',
  bucket_ms INTEGER NOT NULL,
  count INTEGER NOT NULL,
  first_seen_ms INTEGER NOT NULL,
  last_seen_ms INTEGER NOT NULL,
  PRIMARY KEY (kind, tool_name, tier, bucket_ms)
);
CREATE INDEX IF NOT EXISTS idx_problem_diary_bucket ON agent_problem_diary (bucket_ms);
`;

export const diaryMigration = {
  name: "problem-diary",
  up(db: SqlDatabase): void {
    db.exec(DIARY_SCHEMA_SQL);
  },
};

export class SqliteDiaryStore implements DiaryStore {
  constructor(private readonly db: SqlDatabase) {}

  record(event: DiaryEvent): void {
    const n = normalize(event);
    if (n === null) return;
    this.db
      .prepare(
        `INSERT INTO agent_problem_diary (kind, tool_name, tier, bucket_ms, count, first_seen_ms, last_seen_ms)
         VALUES (?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT(kind, tool_name, tier, bucket_ms) DO UPDATE SET count = count + 1,
           first_seen_ms = MIN(first_seen_ms, excluded.first_seen_ms),
           last_seen_ms = MAX(last_seen_ms, excluded.last_seen_ms)`,
      )
      .run(n.kind, n.tool, n.tier, n.bucket, n.at, n.at);
  }

  aggregate(sinceMs: number): DiaryRow[] {
    const rows = this.db
      .prepare(
        `SELECT kind, tool_name, tier, count, first_seen_ms, last_seen_ms FROM agent_problem_diary
         WHERE bucket_ms + ? > ?`,
      )
      .all(DIARY_BUCKET_MS, sinceMs) as {
      kind: string;
      tool_name: string;
      tier: string;
      count: number;
      first_seen_ms: number;
      last_seen_ms: number;
    }[];
    return mergeRows(
      rows.map((r) => [
        r.kind,
        r.tool_name,
        r.tier,
        { count: Number(r.count), first: Number(r.first_seen_ms), last: Number(r.last_seen_ms) },
      ]),
    );
  }

  prune(beforeMs: number): number {
    return Number(
      this.db.prepare("DELETE FROM agent_problem_diary WHERE bucket_ms < ?").run(beforeMs).changes,
    );
  }
}
