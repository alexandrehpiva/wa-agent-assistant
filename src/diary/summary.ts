/**
 * Aggregated diary summary for the `wa_diary_summary` tool (T0, read-only) and retention. The result
 * has only counters, kinds, tool names and tiers: nothing the owner wrote.
 */
import { z } from "zod";
import { DEFAULT_DIARY_RETENTION_MS, type DiaryRow, type DiaryStore } from "./store.js";

export const MAX_SUMMARY_ROWS = 50;
const HOUR_MS = 3_600_000;

export const diarySummaryInput = z.strictObject({
  sinceHours: z.number().int().min(1).max(720).optional(),
});
export type DiarySummaryInput = z.infer<typeof diarySummaryInput>;
export const DEFAULT_SUMMARY_HOURS = 24;

export interface DiarySummary {
  sinceMs: number;
  totalEvents: number;
  rows: DiaryRow[];
  truncated: boolean;
}

export function summarizeDiary(store: DiaryStore, options: { sinceMs: number }): DiarySummary {
  const all = store
    .aggregate(options.sinceMs)
    .sort((a, b) => b.count - a.count || b.lastSeenMs - a.lastSeenMs || a.kind.localeCompare(b.kind));
  return {
    sinceMs: options.sinceMs,
    totalEvents: all.reduce((sum, row) => sum + row.count, 0),
    rows: all.slice(0, MAX_SUMMARY_ROWS),
    truncated: all.length > MAX_SUMMARY_ROWS,
  };
}

/** Tool input (hours) converted into a window; the clock comes from the caller. */
export function summarizeDiaryForTool(
  store: DiaryStore,
  input: DiarySummaryInput,
  now: number,
): DiarySummary {
  const parsed = diarySummaryInput.parse(input);
  return summarizeDiary(store, { sinceMs: now - (parsed.sinceHours ?? DEFAULT_SUMMARY_HOURS) * HOUR_MS });
}

export function pruneDiary(store: DiaryStore, options: { now: number; retentionMs?: number }): number {
  return store.prune(options.now - (options.retentionMs ?? DEFAULT_DIARY_RETENTION_MS));
}
