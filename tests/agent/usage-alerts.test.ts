/**
 * AC-O-69: passing the plan usage percentage or the replies of the day raises ONE informational notice, never blocks
 * anything, and nothing at all when the alert is off. The deduplication (per account and window, once per day, kept
 * across a restart) is tested here.
 */
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AccountAdvice, AdvisedAccount } from "../../src/agent/backends/account-advisor.js";
import { BackendQueue } from "../../src/agent/backends/index.js";
import { RunLimiter, SqliteAgentStore } from "../../src/agent/index.js";
import {
  ALERT_MEMORY_FILE,
  type AlertMemory,
  type AlertThresholds,
  FileAlertMemory,
  localDay,
  UsageAlerts,
} from "../../src/agent/usage-alerts.js";
import { parseAssistantConfig } from "../../src/policy/index.js";
import { FakeClock } from "../helpers/fake-clock.js";

const HOUR = 3_600_000;

function account(overrides: Partial<AdvisedAccount> = {}): AdvisedAccount {
  return {
    id: "main",
    configDir: null,
    measured: true,
    measuredAt: 1,
    blocked: false,
    blockedUntil: null,
    headroomPercent: null,
    fiveHourPercent: 10,
    fiveHourResetsAt: 1_000,
    weeklyPercent: 10,
    weeklyResetsAt: 9_000,
    ...overrides,
  };
}

function setup(thresholds: AlertThresholds = { planUsagePercent: 80, dailyTurns: 150 }) {
  const clock = new FakeClock(Date.UTC(2026, 11, 13, 15, 0, 0));
  const state = {
    thresholds,
    accounts: [account()] as AdvisedAccount[],
    runs: [] as number[],
    memory: { plan: {}, turnsDay: null } as AlertMemory,
    said: [] as string[],
    refreshes: 0,
    zone: "America/Sao_Paulo" as string | null,
    failAnnounce: false,
    warnings: [] as string[],
  };
  const alerts = new UsageAlerts({
    thresholds: () => state.thresholds,
    advisor: {
      read: (): AccountAdvice => ({
        fetchedAt: clock.now(),
        activeAccountId: null,
        accounts: state.accounts,
      }),
      refresh: async () => {
        state.refreshes += 1;
      },
    },
    runsSince: (since) => state.runs.filter((at) => at >= since).length,
    clock,
    timeZone: () => state.zone,
    memory: {
      load: () => structuredClone(state.memory),
      save: (memory) => {
        state.memory = structuredClone(memory);
      },
    },
    announce: async (text) => {
      if (state.failAnnounce) throw new Error("not delivered");
      state.said.push(text);
    },
    logger: { warn: (_obj, msg) => void state.warnings.push(msg ?? "") },
  });
  const run = async (): Promise<void> => {
    alerts.afterRun();
    await alerts.idle();
  };
  return { clock, state, alerts, run };
}

describe("AC-O-69: plan usage", () => {
  it("Given usage above the percentage, When a run ends, Then one informational notice is raised that names the account, the window and says nothing is blocked", async () => {
    const t = setup();
    t.state.accounts = [account({ fiveHourPercent: 83 })];

    await t.run();

    expect(t.state.said).toHaveLength(1);
    expect(t.state.said[0]).toContain("main");
    expect(t.state.said[0]).toContain("83%");
    expect(t.state.said[0]).toContain("5-hour");
    expect(t.state.said[0]).toContain("Nothing is blocked");
    expect(t.state.refreshes).toBe(1);
  });

  it("Given usage exactly at the percentage, When a run ends, Then it counts as reached", async () => {
    const t = setup({ planUsagePercent: 80, dailyTurns: null });
    t.state.accounts = [account({ weeklyPercent: 80 })];

    await t.run();

    expect(t.state.said).toHaveLength(1);
    expect(t.state.said[0]).toContain("weekly");
  });

  it("Given usage below the percentage, When runs end, Then nothing is said", async () => {
    const t = setup();
    t.state.accounts = [account({ fiveHourPercent: 79.9, weeklyPercent: 12 })];

    await t.run();

    expect(t.state.said).toEqual([]);
  });

  it("Given the alert off, When usage is at 100%, Then nothing is said and the account manager is not even asked", async () => {
    const t = setup({ planUsagePercent: null, dailyTurns: null });
    t.state.accounts = [account({ fiveHourPercent: 100, weeklyPercent: 100 })];

    await t.run();

    expect(t.state.said).toEqual([]);
    expect(t.state.refreshes).toBe(0);
    expect(t.state.memory).toEqual({ plan: {}, turnsDay: null });
  });

  it("Given an account that was not measured, When its numbers look high, Then they are not trusted and nothing is said", async () => {
    const t = setup();
    t.state.accounts = [account({ measured: false, fiveHourPercent: 99 })];

    await t.run();

    expect(t.state.said).toEqual([]);
  });

  it("Given usage that stays above the percentage, When many runs end, Then the notice is not repeated", async () => {
    const t = setup();
    t.state.accounts = [account({ fiveHourPercent: 90 })];

    for (let index = 0; index < 5; index += 1) await t.run();

    expect(t.state.said).toHaveLength(1);
  });

  it("Given a notice already sent, When the usage falls under the percentage and rises again, Then it is armed again and says it once more", async () => {
    const t = setup();
    t.state.accounts = [account({ fiveHourPercent: 90 })];
    await t.run();
    t.state.accounts = [account({ fiveHourPercent: 20 })];
    await t.run();
    t.state.accounts = [account({ fiveHourPercent: 85 })];
    await t.run();

    expect(t.state.said).toHaveLength(2);
  });

  it("Given a notice already sent, When the window renews (a new reset instant) and is high again, Then it says it for the new window", async () => {
    const t = setup();
    t.state.accounts = [account({ fiveHourPercent: 90, fiveHourResetsAt: 1_000 })];
    await t.run();
    t.state.accounts = [account({ fiveHourPercent: 90, fiveHourResetsAt: 2_000 })];
    await t.run();

    expect(t.state.said).toHaveLength(2);
  });

  it("Given two accounts and two windows above the percentage, When a run ends, Then each gets its own notice, once", async () => {
    const t = setup();
    t.state.accounts = [
      account({ id: "main", fiveHourPercent: 91, weeklyPercent: 95 }),
      account({ id: "spare", fiveHourPercent: 88 }),
    ];

    await t.run();
    await t.run();

    expect(t.state.said).toHaveLength(3);
    expect(t.state.said.filter((text) => text.includes("main"))).toHaveLength(2);
  });

  it("Given a restart (a new alerts object reading the same memory), When usage is still high, Then the notice is not repeated", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wa-alerts-"));
    try {
      const said: string[] = [];
      const make = () =>
        new UsageAlerts({
          thresholds: () => ({ planUsagePercent: 80, dailyTurns: null }),
          advisor: {
            read: () => ({
              fetchedAt: 1,
              activeAccountId: null,
              accounts: [account({ fiveHourPercent: 99 })],
            }),
            refresh: async () => undefined,
          },
          runsSince: () => 0,
          clock: new FakeClock(),
          timeZone: () => null,
          memory: new FileAlertMemory(dir),
          announce: async (text) => void said.push(text),
        });
      const first = make();
      first.afterRun();
      await first.idle();
      const second = make();
      second.afterRun();
      await second.idle();

      expect(said).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("AC-O-69: replies of the day", () => {
  const sixInTheMorning = Date.UTC(2026, 11, 13, 9, 0, 0);

  it("Given fewer replies today than the alert, When a run ends, Then nothing is said", async () => {
    const t = setup({ planUsagePercent: null, dailyTurns: 150 });
    t.state.runs = Array.from({ length: 149 }, (_, index) => sixInTheMorning + index);

    await t.run();

    expect(t.state.said).toEqual([]);
  });

  it("Given the alert reached, When runs keep ending the same day, Then it is said once", async () => {
    const t = setup({ planUsagePercent: null, dailyTurns: 150 });
    t.state.runs = Array.from({ length: 150 }, (_, index) => sixInTheMorning + index);

    await t.run();
    t.state.runs.push(sixInTheMorning + 1000);
    await t.run();

    expect(t.state.said).toHaveLength(1);
    expect(t.state.said[0]).toContain("150");
    expect(t.state.said[0]).toContain("Nothing is blocked");
  });

  it("Given an alert said yesterday, When the count reaches it again today, Then it is said again (once per day)", async () => {
    const t = setup({ planUsagePercent: null, dailyTurns: 20 });
    t.state.runs = Array.from({ length: 20 }, (_, index) => sixInTheMorning + index);
    await t.run();
    t.clock.advance(24 * HOUR);
    t.state.runs.push(...Array.from({ length: 20 }, (_, index) => t.clock.now() - HOUR + index));

    await t.run();

    expect(t.state.said).toHaveLength(2);
  });

  it("Given runs from before the owner's midnight, When counting the day, Then they do not count (the day is the owner's local day)", async () => {
    const t = setup({ planUsagePercent: null, dailyTurns: 20 });
    // 15:00 UTC is 12:00 in Sao Paulo; local midnight was at 03:00 UTC.
    const beforeMidnight = Date.UTC(2026, 11, 13, 2, 0, 0);
    t.state.runs = Array.from({ length: 19 }, (_, index) => beforeMidnight + index).concat(
      Array.from({ length: 19 }, (_, index) => Date.UTC(2026, 11, 13, 4, 0, 0) + index),
    );

    await t.run();

    expect(t.state.said).toEqual([]);
  });

  it("Given the alert off, When the day has 1000 replies, Then nothing is said", async () => {
    const t = setup({ planUsagePercent: 80, dailyTurns: null });
    t.state.runs = Array.from({ length: 1000 }, (_, index) => sixInTheMorning + index);

    await t.run();

    expect(t.state.said).toEqual([]);
  });

  it("Given a time zone and a moment, When asking for the local day, Then the key and the start are the owner's", () => {
    const day = localDay(Date.UTC(2026, 11, 13, 15, 30, 0), "America/Sao_Paulo");

    expect(day.key).toBe("2026-12-13");
    expect(day.startMs).toBe(Date.UTC(2026, 11, 13, 3, 0, 0));
    expect(localDay(Date.UTC(2026, 11, 13, 1, 0, 0), "America/Sao_Paulo").key).toBe("2026-12-12");
  });
});

describe("the alerts never get in the way", () => {
  it("Given a notice that cannot be delivered, When a run ends, Then nothing throws, the run is not touched and the failure is logged without text", async () => {
    const t = setup();
    t.state.accounts = [account({ fiveHourPercent: 95 })];
    t.state.failAnnounce = true;

    await expect(t.run()).resolves.toBeUndefined();

    expect(t.state.warnings).toEqual(["usage alerts check failed"]);
  });

  it("Given an account manager that answers nothing, When a run ends, Then no alert is raised and no error", async () => {
    const t = setup();
    const alerts = new UsageAlerts({
      thresholds: () => ({ planUsagePercent: 80, dailyTurns: null }),
      advisor: { read: () => null, refresh: async () => undefined },
      runsSince: () => 0,
      clock: t.clock,
      timeZone: () => null,
      memory: { load: () => ({ plan: {}, turnsDay: null }), save: () => undefined },
      announce: async (text) => void t.state.said.push(text),
    });

    alerts.afterRun();
    await alerts.idle();

    expect(t.state.said).toEqual([]);
  });

  it("Given the limiter, When a run succeeds or fails, Then the alerts are told the run ended, and a high usage never makes the limiter refuse", () => {
    const clock = new FakeClock();
    const store = new SqliteAgentStore({ path: ":memory:", clock });
    const config = parseAssistantConfig({});
    let ended = 0;
    const limiter = new RunLimiter({
      config: () => config.limits,
      runs: store.runs,
      state: store.state,
      backends: new BackendQueue({ specs: () => config.backends, state: store.backends, clock }),
      clock,
      onRunEnded: () => {
        ended += 1;
      },
    });

    limiter.recordSuccess();
    limiter.recordFailure();

    expect(ended).toBe(2);
    expect(limiter.check()).toEqual({ ok: true });
  });
});

describe("the memory file", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("Given a memory saved, When read back, Then it is the same, private to the owner, and a damaged file reads as empty", () => {
    dir = mkdtempSync(join(tmpdir(), "wa-alerts-"));
    const memory = new FileAlertMemory(dir);
    memory.save({ plan: { "main|5h": "1000" }, turnsDay: "2026-12-13" });

    expect(memory.load()).toEqual({ plan: { "main|5h": "1000" }, turnsDay: "2026-12-13" });
    expect(statSync(join(dir, ALERT_MEMORY_FILE)).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(dir, ALERT_MEMORY_FILE), "utf8")).not.toMatch(/\d+% of its/);

    writeFileSync(join(dir, ALERT_MEMORY_FILE), "{ not json");
    expect(memory.load()).toEqual({ plan: {}, turnsDay: null });
  });
});
