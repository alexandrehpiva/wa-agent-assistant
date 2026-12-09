import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  type DiaryStore,
  diaryMigration,
  MemoryDiaryStore,
  SqliteDiaryStore,
} from "../../src/diary/store.js";
import { pruneDiary, summarizeDiary, summarizeDiaryForTool } from "../../src/diary/summary.js";

const T0 = 1_800_000_000_000;
const H = 3_600_000;
const CANARY = "CANARY-diary-9c41 minha senha";

const factories: [string, () => { store: DiaryStore; db?: DatabaseSync }][] = [
  ["memory", () => ({ store: new MemoryDiaryStore() })],
  [
    "sqlite",
    () => {
      const db = new DatabaseSync(":memory:");
      diaryMigration.up(db);
      return { store: new SqliteDiaryStore(db), db };
    },
  ],
];

describe.each(factories)("diary store (%s)", (_name, make) => {
  it("given repeated events, when aggregated, then count and first/last seen are kept per key", () => {
    const { store } = make();
    store.record({ kind: "approval_denied", toolName: "wa_send_text", tier: "T2", at: T0 });
    store.record({ kind: "approval_denied", toolName: "wa_send_text", tier: "T2", at: T0 + 2 * H });
    store.record({ kind: "tool_error", toolName: "wa_send_text", tier: "T2", at: T0 });
    const rows = summarizeDiary(store, { sinceMs: T0 - H }).rows;
    const denied = rows.find((r) => r.kind === "approval_denied");
    expect(denied).toMatchObject({
      count: 2,
      firstSeenMs: T0,
      lastSeenMs: T0 + 2 * H,
      toolName: "wa_send_text",
      tier: "T2",
    });
    expect(rows).toHaveLength(2);
  });
  it("given events with no tool or tier, when aggregated, then they are null", () => {
    const { store } = make();
    store.record({ kind: "launch_error", at: T0 });
    expect(summarizeDiary(store, { sinceMs: 0 }).rows[0]).toMatchObject({
      toolName: null,
      tier: null,
      count: 1,
    });
  });
  it("given a free-text tool name and a bad kind, when recorded, then the text never lands and the bad kind is dropped", () => {
    const { store, db } = make();
    store.record({ kind: "tool_error", toolName: CANARY, tier: "T9" as never, at: T0 });
    store.record({ kind: "nope" as never, at: T0 });
    const summary = summarizeDiary(store, { sinceMs: 0 });
    expect(summary.rows).toHaveLength(1);
    expect(summary.rows[0]).toMatchObject({ toolName: "unknown", tier: null });
    expect(JSON.stringify(summary)).not.toContain("CANARY");
    if (db)
      expect(JSON.stringify(db.prepare("SELECT * FROM agent_problem_diary").all())).not.toContain("CANARY");
  });
  it("given old and new events, when summarising a window, then old buckets are excluded; rows sort by count", () => {
    const { store } = make();
    store.record({ kind: "access_denied", toolName: "a", at: T0 - 10 * H });
    store.record({ kind: "tool_error", toolName: "b", at: T0 });
    store.record({ kind: "tool_error", toolName: "c", at: T0 });
    store.record({ kind: "tool_error", toolName: "c", at: T0 });
    const summary = summarizeDiary(store, { sinceMs: T0 - H });
    expect(summary.rows.map((r) => r.toolName)).toEqual(["c", "b"]);
    expect(summary.totalEvents).toBe(3);
  });
  it("given retention, when pruned, then only buckets older than the cutoff go", () => {
    const { store } = make();
    store.record({ kind: "tool_error", toolName: "old", at: T0 - 40 * 24 * H });
    store.record({ kind: "tool_error", toolName: "new", at: T0 });
    expect(pruneDiary(store, { now: T0 })).toBe(1);
    expect(summarizeDiary(store, { sinceMs: 0 }).rows.map((r) => r.toolName)).toEqual(["new"]);
  });
  it("given more than the row cap, when summarised, then it is truncated and flagged", () => {
    const { store } = make();
    for (let i = 0; i < 60; i++) store.record({ kind: "tool_error", toolName: `t${i}`, at: T0 });
    const s = summarizeDiary(store, { sinceMs: 0 });
    expect(s.rows).toHaveLength(50);
    expect(s.truncated).toBe(true);
  });
});

describe("diary tool entry", () => {
  it("given sinceHours, when summarised for the tool, then the window is computed from now; bad input is rejected", () => {
    const store = new MemoryDiaryStore();
    store.record({ kind: "tool_error", toolName: "x", at: T0 - 5 * H });
    expect(summarizeDiaryForTool(store, { sinceHours: 1 }, T0).totalEvents).toBe(0);
    expect(summarizeDiaryForTool(store, { sinceHours: 6 }, T0).totalEvents).toBe(1);
    expect(() => summarizeDiaryForTool(store, { sinceHours: 0 }, T0)).toThrow();
    expect(() => summarizeDiaryForTool(store, { text: "x" } as never, T0)).toThrow();
  });
  it("given the migration run twice, when applied, then it is idempotent", () => {
    const db = new DatabaseSync(":memory:");
    diaryMigration.up(db);
    expect(() => diaryMigration.up(db)).not.toThrow();
  });
});
