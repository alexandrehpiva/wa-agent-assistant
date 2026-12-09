import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { watchDoctorChecks } from "../../src/watch/doctor.js";
import { SqliteWatchStore } from "../../src/watch/store.js";
import { spec, VINI } from "./helpers.js";

const NOW = new Date(2026, 10, 24, 10, 0).getTime();

function setup() {
  const agentDb = new DatabaseSync(":memory:");
  const store = new SqliteWatchStore(agentDb);
  const messagesDb = new DatabaseSync(":memory:");
  messagesDb.exec("CREATE TABLE messages (seq INTEGER, timestamp INTEGER)");
  return { agentDb, store, messagesDb };
}

describe("wa doctor: watches", () => {
  it("Given no watch tables, when checked, then it says there are none", () => {
    expect(watchDoctorChecks({ agentDb: null, messagesDb: null, now: NOW, daemonRunning: true })).toEqual([
      { name: "Watches", status: "ok", detail: "none yet (tables not created)" },
    ]);
  });

  it("Given a healthy watch, when checked, then it reports the rule, the hours and the last outcome, all ok", () => {
    const { agentDb, store, messagesDb } = setup();
    const job = store.createJob(
      spec({ activeWindow: { days: [1, 2, 3, 4, 5], from: "08:00", to: "20:00" } }),
      "owner_cli",
      1,
    );
    store.claimFire({
      jobId: job.id,
      chatJid: VINI,
      fromSeq: 1,
      toSeq: 2,
      outcome: "notified",
      at: NOW - 60_000,
    });
    store.setCursor(10);
    messagesDb.exec(`INSERT INTO messages VALUES (10, ${NOW - 3_600_000})`);
    const checks = watchDoctorChecks({ agentDb, messagesDb, now: NOW, daemonRunning: true });
    expect(checks.every((c) => c.status === "ok")).toBe(true);
    const line = checks.find((c) => c.name === 'Watch "Atlas"');
    expect(line?.detail).toContain("last notified at 09:59");
    expect(line?.detail).toContain("inside its hours");
    expect(checks.find((c) => c.name === "Watch cursor")?.detail).toContain("up to date");
  });

  it("Given failures in a row, a stuck burst, a lagging cursor and a watch paused by failures, when checked, then each one warns with a fix", () => {
    const { agentDb, store, messagesDb } = setup();
    const job = store.createJob(spec(), "owner_cli", 1);
    store.recordFailure(job.id);
    store.saveBurst({
      jobId: job.id,
      chatJid: VINI,
      firstSeq: 5,
      lastSeq: 5,
      firstAt: NOW - 3_600_000,
      lastAt: NOW - 3_600_000,
      count: 1,
      dueAt: NOW - 3_000_000,
      deferred: false,
    });
    const other = store.createJob(spec({ name: "Other" }), "owner_cli", 1);
    store.setState(other.id, "paused", "failures", 2);
    store.setCursor(10);
    messagesDb.exec(`INSERT INTO messages VALUES (11, ${NOW - 3_600_000}), (12, ${NOW - 60_000})`);
    const checks = watchDoctorChecks({ agentDb, messagesDb, now: NOW, daemonRunning: true });
    const byName = Object.fromEntries(checks.map((c) => [c.name, c]));
    expect(byName['Watch "Atlas"']).toMatchObject({ status: "warn" });
    expect(byName['Watch "Atlas"']?.detail).toContain("1 failure(s) in a row");
    expect(byName['Watch "Atlas"']?.detail).toContain("1 burst(s) overdue");
    expect(byName['Watch "Other"']).toMatchObject({
      status: "warn",
      detail: "paused after consecutive failures",
    });
    expect(byName["Watch cursor"]).toMatchObject({ status: "warn" });
    expect(byName["Watch cursor"]?.detail).toContain("1 message(s) older than 10 min");
  });

  it("Given a scheduled summary, when checked, then the next run time is shown", () => {
    const { agentDb, store, messagesDb } = setup();
    const job = store.createJob(
      spec({
        name: "Digest",
        trigger: "schedule",
        action: "summarize",
        triggerConfig: { cron: "0 18 * * *" },
      }),
      "owner_cli",
      1,
    );
    store.initSchedule(job.id, new Date(2026, 10, 24, 18, 0).getTime(), NOW);
    const checks = watchDoctorChecks({ agentDb, messagesDb, now: NOW, daemonRunning: true });
    expect(checks.find((c) => c.name === 'Watch "Digest"')?.detail).toContain("next summary at 18:00");
  });
});
