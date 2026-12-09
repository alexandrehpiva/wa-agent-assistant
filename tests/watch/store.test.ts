import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { SqliteAgentStore } from "../../src/agent/store/agent-store.js";
import { diaryMigration } from "../../src/diary/store.js";
import { watchMigration, watchV2Migration } from "../../src/watch/schema.js";
import { SqliteWatchStore } from "../../src/watch/store.js";
import { inWindow, nextWindowStart, parseWindow } from "../../src/watch/window.js";
import { FakeClock } from "../helpers/fake-clock.js";
import { GROUP, spec, VINI, watchDb } from "./helpers.js";

describe("watch tables in agent.sqlite", () => {
  it("Given the assistant database, when the watch migration runs after the diary, then the tables exist and opening the store again changes nothing", () => {
    const clock = new FakeClock();
    const agent = new SqliteAgentStore({
      path: ":memory:",
      clock,
      laterMigrations: [diaryMigration, watchMigration, watchV2Migration],
    });
    const tables = (
      agent.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'watch_%'")
        .all() as { name: string }[]
    )
      .map((t) => t.name)
      .sort();
    expect(tables).toEqual([
      "watch_bursts",
      "watch_fires",
      "watch_jobs",
      "watch_meta",
      "watch_proposals",
      "watch_schedule",
      "watch_targets",
    ]);
    const store = new SqliteWatchStore(agent.db);
    store.createJob(spec(), "owner_cli", clock.now());
    // Reopening (the constructor ensures the tables again) deletes and duplicates nothing.
    expect(new SqliteWatchStore(agent.db).listJobs()).toHaveLength(1);
    agent.close();
  });

  it("Given a version 1 database with a live watch, when the version 2 step runs, then the watch, its targets and its fires survive and the group keeps its old 'every message' behavior", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`CREATE TABLE watch_jobs (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, name_norm TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('active', 'paused', 'deleted')),
      trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('inbound_quiet')),
      action_kind TEXT NOT NULL CHECK (action_kind IN ('notify', 'suggest_reply')),
      debounce_sec INTEGER NOT NULL, owner_grace_sec INTEGER NOT NULL, active_window_json TEXT,
      instructions TEXT NOT NULL DEFAULT '', context_json TEXT NOT NULL, max_per_hour INTEGER NOT NULL,
      max_per_day INTEGER NOT NULL, consecutive_failures INTEGER NOT NULL DEFAULT 0, paused_reason TEXT,
      created_by TEXT NOT NULL CHECK (created_by IN ('owner_chat', 'owner_cli')),
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE UNIQUE INDEX idx_watch_jobs_name ON watch_jobs (name_norm) WHERE state != 'deleted';
    CREATE TABLE watch_targets (job_id TEXT NOT NULL, chat_jid TEXT NOT NULL, label TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('person', 'group')), confirmed_at INTEGER NOT NULL,
      PRIMARY KEY (job_id, chat_jid)) WITHOUT ROWID;
    INSERT INTO watch_jobs VALUES ('wch_old', 'Atlas', 'atlas', 'active', 'inbound_quiet', 'suggest_reply', 180, 180,
      NULL, 'direct tone', '{}', 10, 60, 0, NULL, 'owner_chat', 1, 1);
    INSERT INTO watch_targets VALUES ('wch_old', '${GROUP}', 'Group', 'group', 1);`);
    watchV2Migration.up(db);
    const store = new SqliteWatchStore(db);
    const job = store.getJob("wch_old");
    expect(job).toMatchObject({
      name: "Atlas",
      trigger: "inbound_quiet",
      action: "suggest_reply",
      instructions: "direct tone",
    });
    expect(store.targets("wch_old")[0]).toMatchObject({ chatJid: GROUP, groupMode: "all" });
    // The new table accepts the new triggers and the name is still unique.
    expect(() => store.createJob(spec({ name: "atlas" }), "owner_cli", 2)).toThrow(/already exists/);
    const digest = store.createJob(
      spec({
        name: "Digest",
        trigger: "schedule",
        action: "summarize",
        triggerConfig: { cron: "0 18 * * 1-5" },
      }),
      "owner_cli",
      3,
    );
    expect(store.getJob(digest.id)?.triggerConfig.cron).toBe("0 18 * * 1-5");
    // Running it again changes nothing.
    watchV2Migration.up(db);
    expect(store.listJobs()).toHaveLength(2);
  });

  it("Given a watch, when it is edited, then the rule and the targets change, kept targets keep their confirmation and open bursts restart", () => {
    const { store } = watchDb();
    const job = store.createJob(
      spec({
        targets: [
          { chatJid: VINI, label: "Vini", kind: "person" },
          { chatJid: GROUP, label: "Group", kind: "group" },
        ],
      }),
      "owner_cli",
      1,
    );
    // A group with no requested mode opens on mentions only (less noise).
    expect(store.targets(job.id).find((t) => t.chatJid === GROUP)?.groupMode).toBe("mentions");
    store.saveBurst({
      jobId: job.id,
      chatJid: VINI,
      firstSeq: 1,
      lastSeq: 1,
      firstAt: 1,
      lastAt: 1,
      count: 1,
      dueAt: 10,
      deferred: false,
    });
    const edited = store.updateJob(
      job.id,
      { debounceSec: 300, activeWindow: { days: [1, 2, 3, 4, 5], from: "08:00", to: "20:00" } },
      [{ chatJid: GROUP, label: "Internal group", kind: "group", groupMode: "all" }],
      50,
    );
    expect(edited.debounceSec).toBe(300);
    expect(edited.activeWindow?.from).toBe("08:00");
    expect(store.targets(job.id)).toMatchObject([{ chatJid: GROUP, groupMode: "all", confirmedAt: 1 }]);
    expect(store.openBursts(job.id)).toEqual([]);
  });

  it("Given a watch named Atlas, when another one is created as 'atlas', then it is refused, and after deleting it the name is free again", () => {
    const { store } = watchDb();
    const job = store.createJob(spec(), "owner_cli", 1);
    expect(() => store.createJob(spec({ name: "atlas" }), "owner_cli", 2)).toThrow(/already exists/);
    store.setState(job.id, "deleted", null, 3);
    expect(store.createJob(spec({ name: "atlas" }), "owner_cli", 4).name).toBe("atlas");
  });

  it("Given an open burst, when the watch is paused, then the burst is dropped and nothing stays due", () => {
    const { store } = watchDb();
    const job = store.createJob(spec(), "owner_cli", 1);
    store.saveBurst({
      jobId: job.id,
      chatJid: VINI,
      firstSeq: 1,
      lastSeq: 1,
      firstAt: 1,
      lastAt: 1,
      count: 1,
      dueAt: 10,
      deferred: false,
    });
    store.setState(job.id, "paused", "owner", 2);
    expect(store.dueBursts(100)).toEqual([]);
    expect(store.getJob(job.id)?.pausedReason).toBe("owner");
  });

  it("Given the same burst claimed twice (restart, repeated event), when claiming, then only the first claim wins", () => {
    const { store } = watchDb();
    const job = store.createJob(spec(), "owner_cli", 1);
    const entry = { jobId: job.id, chatJid: VINI, fromSeq: 5, toSeq: 7, outcome: "pending" as const, at: 1 };
    expect(store.claimFire(entry)).not.toBeNull();
    expect(store.claimFire(entry)).toBeNull();
  });

  it("Given a card proposal, when it expires or a new one opens, then only the newest valid one is pending", () => {
    const { store } = watchDb();
    const a = store.createProposal({ runId: null, specJson: "{}", now: 0, ttlMs: 100 });
    const b = store.createProposal({ runId: null, specJson: "{}", now: 10, ttlMs: 100 });
    expect(store.pendingProposal(50)?.id).toBe(b);
    expect(a).not.toBe(b);
    expect(store.pendingProposal(200)).toBeNull();
  });
});

describe("active window", () => {
  it("Given 'mon-fri 08:00-20:00', when checking times, then weekdays inside the range pass and weekends and nights wait for the next start", () => {
    const w = parseWindow("mon-fri 08:00-20:00");
    expect(w).toEqual({ days: [1, 2, 3, 4, 5], from: "08:00", to: "20:00" });
    const tuesdayNoon = new Date(2026, 10, 24, 12, 0).getTime();
    const saturdayNoon = new Date(2026, 10, 28, 12, 0).getTime();
    expect(inWindow(w, tuesdayNoon)).toBe(true);
    expect(inWindow(w, saturdayNoon)).toBe(false);
    expect(nextWindowStart(w, saturdayNoon)).toBe(new Date(2026, 10, 30, 8, 0).getTime());
    expect(nextWindowStart(w, new Date(2026, 10, 24, 21, 0).getTime())).toBe(
      new Date(2026, 10, 25, 8, 0).getTime(),
    );
  });

  it("Given 'always' or an invalid window, when parsed, then it is no window or a clear error", () => {
    expect(parseWindow("always")).toBeNull();
    expect(() => parseWindow("de manhã")).toThrow(/invalid window/);
    expect(() => parseWindow("mon-fri 20:00-08:00")).toThrow(/start before it ends/);
  });
});

describe("schedule text", () => {
  it("Given the owner's ways of saying a time, when parsed, then they become cron and read back in words", async () => {
    const { parseScheduleText } = await import("../../src/watch/window.js");
    const { describeCron } = await import("../../src/watch/text.js");
    expect(parseScheduleText("mon-fri 18:00")).toBe("0 18 * * 1-5");
    expect(parseScheduleText("all 8h30")).toBe("30 8 * * *");
    expect(parseScheduleText("fri 17:30")).toBe("30 17 * * 5");
    expect(parseScheduleText("0 9 * * 1")).toBe("0 9 * * 1");
    expect(describeCron("0 18 * * 1-5")).toBe("Mon to Fri at 18:00");
    expect(describeCron("30 8 * * *")).toBe("every day at 08:30");
    expect(() => parseScheduleText("de tarde")).toThrow(/invalid schedule/);
  });
});
