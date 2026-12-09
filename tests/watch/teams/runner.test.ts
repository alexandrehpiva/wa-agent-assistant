import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TeamsEventsRunner, type TeamsEventsRunnerOptions } from "../../../src/watch/teams/runner.js";
import {
  createFakeTeams,
  FAKE_AUTHOR,
  FAKE_MESSAGE_TEXT,
  type FakeTeams,
  type FakeTeamsRun,
  type FakeTeamsStep,
  isAlive,
  MemoryTeamsStore,
  RecordingLogger,
  RecordingSink,
  teamsCursorLine,
  teamsEventLine,
} from "../../helpers/fake-teams-cli.js";
import { waitUntil } from "../../helpers/wait.js";

const ACCOUNT = "work";
const NOT_LOGGED_IN: FakeTeamsStep[] = [
  { stderr: "error NOT_LOGGED_IN: sign in again with teams login\n" },
  { exit: 1 },
];

interface Rig {
  fake: FakeTeams;
  store: MemoryTeamsStore;
  sink: RecordingSink;
  logger: RecordingLogger;
  runner: TeamsEventsRunner;
  newRunner(over?: Partial<TeamsEventsRunnerOptions>): TeamsEventsRunner;
}

const rigs: Rig[] = [];
const runners: TeamsEventsRunner[] = [];

function rig(runs: FakeTeamsRun[], over: Partial<TeamsEventsRunnerOptions> = {}): Rig {
  const fake = createFakeTeams({ runs: { events: runs } });
  const store = new MemoryTeamsStore();
  const sink = new RecordingSink(store);
  const logger = new RecordingLogger();
  const newRunner = (extra: Partial<TeamsEventsRunnerOptions> = {}) => {
    const runner = new TeamsEventsRunner({
      command: fake.command,
      account: ACCOUNT,
      store,
      sink,
      logger,
      env: fake.envSource,
      restartBaseMs: 5,
      restartMaxMs: 20,
      loginRetryMs: 60,
      slowRetryMs: 60_000,
      startFailureThreshold: 3,
      startFailureWindowMs: 10_000,
      killGraceMs: 100,
      // 0 = every delivered batch already counts as a stable start (the unstable-start tests adjust it).
      stableAfterMs: 0,
      ...over,
      ...extra,
    });
    runners.push(runner);
    return runner;
  };
  const made: Rig = { fake, store, sink, logger, runner: newRunner(), newRunner };
  rigs.push(made);
  return made;
}

afterEach(async () => {
  await Promise.all(runners.splice(0).map((r) => r.stop()));
  for (const r of rigs.splice(0)) r.fake.cleanup();
});

const eventsCalls = (r: Rig) => r.fake.calls().filter((c) => c.command === "events");
const hang: FakeTeamsStep = { hang: true };
const batch = (cursor: string, gap = false, events = 1): FakeTeamsStep[] => [
  ...Array.from({ length: events }, (_, i) => ({
    line: teamsEventLine({ id: `work|19:abc@thread.v2|m${cursor}${i}|v1|message.created` }),
  })),
  { line: teamsCursorLine(cursor, gap) },
];

describe("TeamsEventsRunner: delivery", () => {
  it("given a batch from the child, when it arrives, then the sink gets events and cursor and the child runs without a cursor on first start", async () => {
    const r = rig([{ steps: [...batch("c1", false, 2), hang] }]);
    r.runner.start();
    await waitUntil(() => r.sink.batches.length >= 1, "first batch");

    expect(r.sink.batches[0]).toMatchObject({ account: ACCOUNT, cursor: "c1", gap: false });
    expect(r.sink.batches[0]?.events).toHaveLength(2);
    expect(r.sink.batches[0]?.events[0]).toMatchObject({ chatId: "19:abc@thread.v2", chatType: "group" });
    expect(eventsCalls(r)[0]?.args).toEqual(["events", "--account", ACCOUNT, "--follow", "--json"]);
    expect(r.runner.status()).toMatchObject({ state: "running", restarts: 0 });
    expect(r.runner.status().lastCursorAt).not.toBeNull();
  });

  it("given a stored cursor, when the child starts, then it receives --cursor with it", async () => {
    const r = rig([{ steps: [...batch("c2"), hang] }]);
    r.store.cursors.set(ACCOUNT, "stored-cursor");
    r.runner.start();
    await waitUntil(() => r.sink.batches.length >= 1, "first batch");

    expect(eventsCalls(r)[0]?.args).toEqual([
      "events",
      "--account",
      ACCOUNT,
      "--follow",
      "--json",
      "--cursor",
      "stored-cursor",
    ]);
  });

  it("given two batches in a row and a slow sink, when delivered, then they go one at a time and in order", async () => {
    const r = rig([{ steps: [...batch("c1"), ...batch("c2"), hang] }]);
    r.sink.deliveryDelayMs = 40;
    r.runner.start();
    await waitUntil(() => r.sink.batches.length >= 2, "two batches");

    expect(r.sink.maxInFlight).toBe(1);
    expect(r.sink.batches.map((b) => b.cursor)).toEqual(["c1", "c2"]);
  });

  it("given the sink rejects a batch, when the child restarts, then the cursor did not advance and the same batch is delivered again", async () => {
    const r = rig([{ steps: [...batch("c1"), hang] }]);
    r.sink.failNext = 1;
    r.runner.start();
    await waitUntil(() => r.store.loadCursor(ACCOUNT) === "c1", "batch delivered after the retry");

    expect(r.sink.batches.map((b) => b.cursor)).toEqual(["c1", "c1"]);
    const calls = eventsCalls(r);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.args).not.toContain("--cursor");
    expect(isAlive(calls[0]?.pid ?? 0)).toBe(false);
    expect(r.runner.status().restarts).toBe(1);
  });

  it("given a persisted cursor and a child that exits, when it restarts, then the new process gets that cursor", async () => {
    const r = rig([{ steps: [...batch("c1"), { exit: 1 }] }, { steps: [...batch("c2"), hang] }]);
    r.runner.start();
    await waitUntil(() => r.store.loadCursor(ACCOUNT) === "c2", "second batch");

    const calls = eventsCalls(r);
    expect(calls[1]?.args.slice(-2)).toEqual(["--cursor", "c1"]);
    expect(r.sink.batches.map((b) => b.cursor)).toEqual(["c1", "c2"]);
  });
});

describe("TeamsEventsRunner: gap, cursor, login, contract", () => {
  it("given gap batches, when delivered, then the sink sees gap and one notice per gap batch", async () => {
    const r = rig([{ steps: [...batch("c1", true), ...batch("c2", false), ...batch("c3", true), hang] }]);
    r.runner.start();
    await waitUntil(() => r.sink.batches.length >= 3, "three batches");
    await waitUntil(() => r.sink.noticesOf("gap") >= 2, "gap notices");

    expect(r.sink.batches.map((b) => b.gap)).toEqual([true, false, true]);
    expect(r.sink.noticesOf("gap")).toBe(2);
    expect(r.store.noticeGiven(ACCOUNT, "gap")).toBe(false);
  });

  it("given the Teams CLI refuses the stored cursor, when the child exits with INVALID_INPUT, then the cursor is cleared, the owner is told and it restarts from now", async () => {
    const r = rig([
      {
        steps: [{ stderr: "error INVALID_INPUT: The event cursor is not valid.\n" }, { exit: 1 }],
        stepsWithCursor: [{ stderr: "error INVALID_INPUT: The event cursor is not valid.\n" }, { exit: 1 }],
      },
      { steps: [...batch("fresh"), hang] },
    ]);
    r.store.cursors.set(ACCOUNT, "corrupt");
    r.runner.start();
    await waitUntil(() => r.store.loadCursor(ACCOUNT) === "fresh", "restart from now");

    expect(r.sink.notices).toEqual([{ notice: "cursor_invalid", account: ACCOUNT }]);
    const calls = eventsCalls(r);
    expect(calls[0]?.args).toContain("--cursor");
    expect(calls[1]?.args).not.toContain("--cursor");
  });

  it("given NOT_LOGGED_IN, when the child keeps failing, then there is one notice, no loop and silent attempts every retry period", async () => {
    const r = rig([{ steps: NOT_LOGGED_IN }]);
    r.runner.start();
    await waitUntil(() => eventsCalls(r).length >= 3, "silent attempts");

    expect(r.sink.notices).toEqual([{ notice: "login_expired", account: ACCOUNT }]);
    expect(r.store.noticeGiven(ACCOUNT, "login_expired")).toBe(true);
    expect(r.runner.status()).toMatchObject({ state: "login_expired", lastErrorCode: "NOT_LOGGED_IN" });
    expect(eventsCalls(r).length).toBeLessThan(8);
    expect(r.sink.noticesOf("start_failed")).toBe(0);
  });

  it("given AUTH_ERROR, when the child exits, then it is handled as an expired login", async () => {
    const r = rig([{ steps: [{ stderr: "error AUTH_ERROR: token rejected\n" }, { exit: 1 }] }]);
    r.runner.start();
    await waitUntil(() => r.sink.noticesOf("login_expired") >= 1, "login notice");
    expect(r.runner.status().state).toBe("login_expired");
  });

  it("given the login was already announced, when a new runner starts with the same store, then the owner is not told again", async () => {
    const r = rig([{ steps: NOT_LOGGED_IN }]);
    r.runner.start();
    await waitUntil(() => r.sink.noticesOf("login_expired") >= 1, "first notice");
    await r.runner.stop();

    const again = r.newRunner();
    const callsBefore = eventsCalls(r).length;
    again.start();
    await waitUntil(() => eventsCalls(r).length > callsBefore, "attempt by the new runner");
    await again.stop();

    expect(r.sink.noticesOf("login_expired")).toBe(1);
  });

  it("given the login comes back, when an attempt receives a cursor line, then the notice flag is cleared and the next expiry tells again", async () => {
    const r = rig([{ steps: NOT_LOGGED_IN }]);
    r.runner.start();
    await waitUntil(() => r.sink.noticesOf("login_expired") >= 1, "first notice");

    r.fake.setScenario({ runs: { events: [{ steps: [...batch("c1"), hang] }] } });
    await waitUntil(
      () => r.runner.status().state === "running" && r.sink.batches.length >= 1,
      "login restored",
    );
    expect(r.store.noticeGiven(ACCOUNT, "login_expired")).toBe(false);

    r.fake.setScenario({ runs: { events: [{ steps: NOT_LOGGED_IN }] } });
    await r.runner.stop();
    r.newRunner().start();
    await waitUntil(() => r.sink.noticesOf("login_expired") >= 2, "second expiry notice");
  });

  it("given the notice cannot be delivered, when the login is expired, then the runner survives and the flag is not marked", async () => {
    const r = rig([{ steps: NOT_LOGGED_IN }]);
    r.sink.failNotices = true;
    r.runner.start();
    await waitUntil(() => r.sink.noticesOf("login_expired") >= 2, "notice retried on the next episode");

    expect(r.store.noticeGiven(ACCOUNT, "login_expired")).toBe(false);
    expect(r.runner.status().state).toBe("login_expired");
    expect(r.logger.dump()).toContain("teams_source_notice_failed");
  });

  it("given an unknown contract version, when it arrives, then the child is stopped, the owner is told once and it does not restart", async () => {
    const r = rig([{ steps: [{ line: { ...teamsEventLine(), schema: "teams/event@2" } }, hang] }]);
    r.runner.start();
    await waitUntil(() => r.sink.noticesOf("contract_changed") >= 1, "contract notice");
    await waitUntil(() => r.runner.status().state === "stopped", "runner stopped");

    const calls = eventsCalls(r);
    expect(calls).toHaveLength(1);
    await waitUntil(() => !isAlive(calls[0]?.pid ?? 0), "child gone");
    expect(r.store.noticeGiven(ACCOUNT, "contract_changed")).toBe(true);
    expect(r.sink.batches).toHaveLength(0);

    const again = r.newRunner();
    again.start();
    await waitUntil(
      () => eventsCalls(r).length === 2 && again.status().state === "stopped",
      "second runner stops too",
    );
    expect(r.sink.noticesOf("contract_changed")).toBe(1);
  });
});

describe("TeamsEventsRunner: safe child process", () => {
  it("given a cursor with shell metacharacters, when the child starts, then it arrives as one literal argument and no shell runs", async () => {
    const r = rig([{ steps: [...batch("c1"), hang] }]);
    const marker = join(r.fake.home, "pwned");
    const nasty = `a b; touch ${marker} $(touch ${marker}) \`x\``;
    r.store.cursors.set(ACCOUNT, nasty);
    r.runner.start();
    await waitUntil(() => r.sink.batches.length >= 1, "first batch");

    expect(eventsCalls(r)[0]?.args.at(-1)).toBe(nasty);
    expect(existsSync(marker)).toBe(false);
  });

  it("given an environment full of wa-agent-assistant variables, when the child starts, then only the minimal variables pass", async () => {
    const r = rig([{ steps: [...batch("c1"), hang] }]);
    r.runner.start();
    await waitUntil(() => r.sink.batches.length >= 1, "first batch");

    const names = eventsCalls(r)[0]?.envNames ?? [];
    expect(names.filter((n) => n.startsWith("WA_"))).toEqual([]);
    const allowed = new Set([
      "PATH",
      "HOME",
      "TEAMS_AGENT_HOME",
      "TEAMS_AGENT_LOG_LEVEL",
      "__CF_USER_TEXT_ENCODING",
    ]);
    expect(names.filter((n) => !allowed.has(n))).toEqual([]);
    expect(names).toContain("TEAMS_AGENT_HOME");
  });

  it("given junk, a foreign schema and a giant line, when read, then they are dropped and the flow continues without logging content", async () => {
    const r = rig([
      {
        steps: [
          { stdout: `this is not json ${FAKE_MESSAGE_TEXT}\n` },
          { line: { schema: "other-thing@1", note: FAKE_MESSAGE_TEXT } },
          { bigLine: 300_000 },
          { stderr: `error BACKEND_ERROR: ${FAKE_MESSAGE_TEXT} ${FAKE_AUTHOR}\n` },
          ...batch("c1"),
          hang,
        ],
      },
    ]);
    r.runner.start();
    await waitUntil(() => r.sink.batches.length >= 1, "batch after the junk");

    expect(r.sink.batches[0]?.events).toHaveLength(1);
    expect(r.runner.status().invalidLines).toBe(3);
    expect(r.sink.noticesOf("gap")).toBe(1);
    const logged = r.logger.dump();
    expect(logged).toContain("not_json");
    expect(logged).toContain("unknown_schema");
    expect(logged).toContain("too_long");
    for (const secret of [FAKE_MESSAGE_TEXT, FAKE_AUTHOR, "Confidential topic", "this is not json"]) {
      expect(logged).not.toContain(secret);
    }
  });

  it("given an event of another account, when read, then it is dropped as invalid", async () => {
    const r = rig([{ steps: [{ line: { ...teamsEventLine(), account: "outra" } }, ...batch("c1"), hang] }]);
    r.runner.start();
    await waitUntil(() => r.sink.batches.length >= 1, "batch");
    expect(r.sink.batches[0]?.events).toHaveLength(1);
    expect(r.runner.status().invalidLines).toBe(1);
  });
});

describe("TeamsEventsRunner: restarts and stop", () => {
  it("given the command does not exist, when the runner starts, then repeated start failures notify once and slow down", async () => {
    const r = rig([{ steps: [] }]);
    const broken = r.newRunner({ command: join(r.fake.home, "does-not-exist") });
    broken.start();
    await waitUntil(() => r.sink.noticesOf("start_failed") >= 1, "start_failed notice");
    const restarts = broken.status().restarts;
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(r.sink.noticesOf("start_failed")).toBe(1);
    expect(r.store.noticeGiven(ACCOUNT, "start_failed")).toBe(true);
    expect(broken.status().restarts).toBe(restarts);
    expect(restarts).toBe(2);
  });

  it("given a child that exits without an error code, when it keeps failing, then it restarts with backoff and reports start_failed once", async () => {
    const r = rig([{ steps: [{ stderr: `some noise ${FAKE_MESSAGE_TEXT}\n` }, { exit: 3 }] }]);
    r.runner.start();
    await waitUntil(() => r.sink.noticesOf("start_failed") >= 1, "start_failed notice");

    expect(eventsCalls(r)).toHaveLength(3);
    expect(r.runner.status().lastErrorCode).toBeNull();
    expect(r.logger.dump()).not.toContain(FAKE_MESSAGE_TEXT);
  });

  it("given a start_failed episode, when the child finally works, then the flag is cleared", async () => {
    const r = rig([{ steps: [{ exit: 3 }] }]);
    r.runner.start();
    await waitUntil(() => r.store.noticeGiven(ACCOUNT, "start_failed"), "start_failed flag");
    await r.runner.stop();

    r.fake.setScenario({ runs: { events: [{ steps: [...batch("c1"), hang] }] } });
    r.newRunner().start();
    await waitUntil(() => r.sink.batches.length >= 1, "batch");
    expect(r.store.noticeGiven(ACCOUNT, "start_failed")).toBe(false);
  });

  it("given a running child, when the runner stops, then no orphan is left", async () => {
    const r = rig([{ steps: [...batch("c1"), hang] }]);
    r.runner.start();
    await waitUntil(() => r.sink.batches.length >= 1, "batch");
    const pid = eventsCalls(r)[0]?.pid ?? 0;
    expect(isAlive(pid)).toBe(true);

    await r.runner.stop();

    expect(isAlive(pid)).toBe(false);
    expect(r.runner.status().state).toBe("stopped");
    expect(eventsCalls(r)).toHaveLength(1);
  });

  it("given a child that ignores SIGTERM, when the runner stops, then it is killed after the grace period", async () => {
    const r = rig([{ steps: [{ ignoreSigterm: true }, ...batch("c1"), hang] }]);
    r.runner.start();
    await waitUntil(() => r.sink.batches.length >= 1, "batch");
    const pid = eventsCalls(r)[0]?.pid ?? 0;

    await r.runner.stop();

    expect(isAlive(pid)).toBe(false);
  });

  it("given a runner waiting out a backoff, when it stops, then it returns promptly", async () => {
    const r = rig([{ steps: NOT_LOGGED_IN }], { loginRetryMs: 60_000 });
    r.runner.start();
    await waitUntil(() => r.sink.noticesOf("login_expired") >= 1, "notice");
    const started = Date.now();
    await r.runner.stop();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(r.runner.status().state).toBe("stopped");
  });

  it("given a full session, when everything is logged, then no message text, author or topic reached the logger", async () => {
    const r = rig([{ steps: [...batch("c1", true, 3), hang] }]);
    r.runner.start();
    await waitUntil(() => r.sink.noticesOf("gap") >= 1, "gap notice");
    const logged = r.logger.dump();
    for (const secret of [FAKE_MESSAGE_TEXT, FAKE_AUTHOR, "Confidential topic"]) {
      expect(logged).not.toContain(secret);
    }
  });
});

describe("TeamsEventsRunner: unstable starts, lost lines, flags", () => {
  it("given a child that prints a cursor and exits at once, when it keeps doing so, then the backoff grows and start_failed fires", async () => {
    const r = rig([{ steps: [...batch("c1"), { exit: 1 }] }], {
      stableAfterMs: 60_000,
      restartBaseMs: 100,
      restartMaxMs: 5_000,
      random: () => 1,
      startFailureThreshold: 4,
    });
    r.runner.start();
    await waitUntil(() => r.sink.noticesOf("start_failed") >= 1, "start_failed notice");
    const times = r.sink.batchTimes;
    const gaps = times.slice(1).map((t, i) => t - (times[i] ?? 0));

    expect(times).toHaveLength(4);
    expect(gaps[1]).toBeGreaterThan(gaps[0] ?? 0);
    expect(gaps[2]).toBeGreaterThan(gaps[1] ?? 0);
    const calls = eventsCalls(r).length;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(eventsCalls(r)).toHaveLength(calls);
    expect(r.sink.noticesOf("start_failed")).toBe(1);
  });

  it("given a child that stays alive past the stable period, when it delivers again, then the start_failed episode ends", async () => {
    const r = rig([{ steps: [...batch("c1"), { sleep: 900 }, ...batch("c2"), hang] }], {
      stableAfterMs: 600,
    });
    r.store.markNotice(ACCOUNT, "start_failed");
    r.runner.start();
    await waitUntil(() => r.sink.batches.length >= 1, "first batch");
    expect(r.store.noticeGiven(ACCOUNT, "start_failed")).toBe(true);
    await waitUntil(() => r.sink.batches.length >= 2, "second batch");
    expect(r.store.noticeGiven(ACCOUNT, "start_failed")).toBe(false);
  });

  it("given an invalid event between valid ones, when the batch closes, then the owner gets one gap notice and the batch still goes through", async () => {
    const r = rig([
      {
        steps: [
          { line: teamsEventLine({ id: "work|19:abc@thread.v2|ok1|v1|message.created" }) },
          { line: { ...teamsEventLine(), chat: { id: "48:notes", type: "self" } } },
          { line: teamsEventLine({ id: "work|19:abc@thread.v2|ok2|v1|message.created" }) },
          { line: teamsCursorLine("c1") },
          ...batch("c2"),
          hang,
        ],
      },
    ]);
    r.runner.start();
    await waitUntil(() => r.sink.batches.length >= 2, "two batches");

    expect(r.sink.batches[0]?.events).toHaveLength(2);
    expect(r.sink.noticesOf("gap")).toBe(1);
    expect(r.store.noticeGiven(ACCOUNT, "gap")).toBe(false);
  });

  it("given the contract flag from an earlier episode, when a valid cursor line arrives, then the flag is cleared", async () => {
    const r = rig([{ steps: [...batch("c1"), hang] }]);
    r.store.markNotice(ACCOUNT, "contract_changed");
    r.runner.start();
    await waitUntil(() => r.sink.batches.length >= 1, "batch");
    expect(r.store.noticeGiven(ACCOUNT, "contract_changed")).toBe(false);
  });

  it("given a child that stays in the daemon's process group, when it runs, then it is not detached and stop still leaves no orphan", async () => {
    const r = rig([{ steps: [...batch("c1"), hang] }]);
    r.runner.start();
    await waitUntil(() => r.sink.batches.length >= 1, "batch");
    const pid = eventsCalls(r)[0]?.pid ?? 0;
    const pgid = execFileSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).trim();
    expect(pgid).toBe(
      execFileSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" }).trim(),
    );

    await r.runner.stop();
    expect(isAlive(pid)).toBe(false);
  });
});
