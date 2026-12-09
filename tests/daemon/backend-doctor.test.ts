import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatLocal } from "../../src/agent/daemon-state.js";
import { SqliteAgentStore } from "../../src/agent/store/agent-store.js";
import type { ExecText } from "../../src/agent/usage-probe.js";
import { approvedConfigPath, saveApprovedConfig } from "../../src/daemon/approved-config.js";
import {
  backendDoctorChecks,
  queryRunningBackends,
  type RunningBackends,
  runBackendDoctor,
} from "../../src/daemon/backend-doctor.js";
import {
  accountOf,
  type BackendSpec,
  HOME_ACCOUNT_LABEL,
  parseAssistantConfig,
} from "../../src/policy/assistant-config-schema.js";
import { defaultPolicyConfig } from "../../src/policy/config-schema.js";
import { FAKE_CLAUDE_PATH, FakeClaudeProcess } from "../helpers/fake-claude-runner.js";
import { FakeClock } from "../helpers/fake-clock.js";

let fake: FakeClaudeProcess;
let root: string;
let stateDir: string;
let account2: string;
let clock: FakeClock;

beforeEach(() => {
  fake = new FakeClaudeProcess();
  root = mkdtempSync(join(tmpdir(), "backend-doctor-"));
  stateDir = join(root, "state");
  account2 = join(root, "account-2");
  mkdirSync(account2);
  mkdirSync(stateDir);
  clock = new FakeClock();
  approvedQueue = null;
});
afterEach(() => {
  fake.cleanup();
  rmSync(root, { recursive: true, force: true });
});

/** `claude auth status` through the fake claude: each account (folder) answers its own JSON; the received environment is recorded. */
function fakeAuthStatus(seen: { configDir: string | undefined }[]): ExecText {
  return (_command, args, options) => {
    seen.push({ configDir: options.env.CLAUDE_CONFIG_DIR });
    return new Promise((resolve, reject) => {
      const child = execFile(
        process.execPath,
        [FAKE_CLAUDE_PATH, ...args],
        { cwd: options.cwd, env: { ...options.env, ...fake.env }, timeout: options.timeoutMs },
        (error, stdout) => (error ? reject(error) : resolve(String(stdout))),
      );
      child.stdin?.end();
    });
  };
}

const queue = (backends: unknown): BackendSpec[] => parseAssistantConfig({ backends }).backends;
const twoAccounts = () => queue([{ id: "claude-1" }, { id: "claude-2", configDir: account2 }]);

/** Latest approved queue; by default the daemon runs with it. */
let approvedQueue: BackendSpec[] | null = null;

/** Saves the approved snapshot with this queue, as the daemon does after the authenticator code. */
async function approve(backends: BackendSpec[]): Promise<void> {
  approvedQueue = backends;
  await saveApprovedConfig(approvedConfigPath(stateDir), {
    policy: defaultPolicyConfig(stateDir, "darwin"),
    assistant: parseAssistantConfig({ backends }),
  });
}

function blockAccount(spec: BackendSpec, until: number): void {
  const store = new SqliteAgentStore({ path: join(stateDir, "agent.sqlite"), clock });
  store.backends.recordBlock(
    { account: accountOf(spec), backendId: spec.id },
    { reason: "usage_limit", until, failure: "usage_limit" },
  );
  store.close();
}

function loggedIn(): void {
  fake.setScenario({
    steps: [{ raw: '{"loggedIn":true}' }],
    byConfigDir: { [account2]: [{ raw: '{"loggedIn":true}' }] },
  });
}

/** Default `running`: the daemon runs the assistant with the approved queue (with no snapshot, the default one). */
async function doctor(
  configured: BackendSpec[],
  seen: { configDir: string | undefined }[] = [],
  running: RunningBackends = { state: "running", backends: approvedQueue ?? queue([{ id: "claude-1" }]) },
) {
  return runBackendDoctor({
    stateDir,
    configured,
    running,
    command: "/usr/local/bin/claude",
    home: root,
    parentEnv: { PATH: process.env.PATH ?? "", HOME: root, CLAUDE_CONFIG_DIR: "/must/not/leak" },
    exec: fakeAuthStatus(seen),
    now: clock.now(),
  });
}

/** Runs the copyable command of the login line in `/bin/sh`, swapping `claude` for `printenv`. */
function shellValueOf(fix: string | undefined): string {
  const command = /^Run `(.*) claude auth login`\.$/.exec(fix ?? "")?.[1];
  if (command === undefined) throw new Error(`not a login command: ${fix}`);
  return execFileSync("/bin/sh", ["-c", `${command} /usr/bin/printenv CLAUDE_CONFIG_DIR`], {
    encoding: "utf8",
  }).replace(/\n$/, "");
}

class EmptyNineRouterKeychain {
  read(): null {
    return null;
  }
  write(): void {
    throw new Error("not used");
  }
  exists(): boolean {
    return false;
  }
  remove(): void {}
}

describe("wa doctor: assistant backends", () => {
  it("Given openai-http without a Keychain API key, when the doctor runs, then needs login suggests wa 9router key set", async () => {
    const backends = queue([
      { id: "claude-1" },
      {
        id: "9router",
        kind: "openai-http",
        model: "nim-combo",
        classes: ["aux-no-tools"],
      },
    ]);
    await approve(backends);
    loggedIn();

    const checks = await runBackendDoctor({
      stateDir,
      configured: backends,
      running: { state: "running", backends },
      command: process.execPath,
      home: root,
      exec: fakeAuthStatus([]),
      nineRouterKeychain: new EmptyNineRouterKeychain(),
      now: clock.now(),
    });

    const nine = checks.find((check) => check.name === "Assistant backend 9router");
    expect(nine).toMatchObject({
      status: "warn",
      detail: "needs login; skipped until it is logged in",
      fix: "Run `wa 9router key set`.",
    });
  });
  it("(h) Given one account logged in, one blocked by the usage limit and one without login, when the doctor runs, then each line says ok, blocked until HH:MM or needs login, without the folder", async () => {
    const missing = join(root, "account-3");
    const backends = queue([
      { id: "claude-1" },
      { id: "claude-2", configDir: account2 },
      { id: "claude-3", configDir: missing },
    ]);
    await approve(backends);
    const resetsAt = clock.now() + 90 * 60_000;
    blockAccount(backends[1] as BackendSpec, resetsAt);
    loggedIn();
    const seen: { configDir: string | undefined }[] = [];

    const checks = await doctor(backends, seen);

    const hhmm = formatLocal(resetsAt, clock.now());
    expect(checks).toEqual([
      {
        name: "Assistant backend claude-1",
        status: "ok",
        detail: "ok (serves assistant-turn, aux-no-tools, dev sessions)",
      },
      {
        name: "Assistant backend claude-2",
        status: "warn",
        detail: `blocked until ${hhmm} (usage limit); claude-1 answers meanwhile`,
      },
      {
        name: "Assistant backend claude-3",
        status: "warn",
        detail: "needs login; skipped until it is logged in",
        fix: `Run \`CLAUDE_CONFIG_DIR=${missing} claude auth login\`.`,
      },
    ]);
    expect(checks.map((check) => check.detail).join("\n")).not.toContain(account2);
    expect(seen).toEqual([{ configDir: undefined }, { configDir: account2 }]);
  });

  it("(h) Given an account the CLI reports as not logged in, when the doctor runs, then it needs login with the command for that folder", async () => {
    await approve(twoAccounts());
    fake.setScenario({
      steps: [{ raw: '{"loggedIn":true}' }],
      byConfigDir: { [account2]: [{ raw: '{"loggedIn":false}' }] },
    });

    const checks = await doctor(twoAccounts());

    expect(checks.map((check) => [check.status, check.detail])).toEqual([
      ["ok", "ok (serves assistant-turn, aux-no-tools, dev sessions)"],
      ["warn", "needs login; skipped until it is logged in"],
    ]);
    expect(shellValueOf(checks[1]?.fix)).toBe(account2);
  });

  it("(h) Given no agent database yet and no claude binary, when the doctor runs, then every account is listed as ok with the login not checked", async () => {
    await approve(twoAccounts());

    const checks = await runBackendDoctor({
      stateDir,
      configured: twoAccounts(),
      running: { state: "running", backends: twoAccounts() },
      command: null,
      home: root,
      now: clock.now(),
    });

    expect(checks.map((check) => check.detail)).toEqual([
      "ok (serves assistant-turn, aux-no-tools, dev sessions; login not checked)",
      "ok (serves assistant-turn, aux-no-tools; login not checked)",
    ]);
  });

  it("(h) Given a login failure recorded by the router and no login check, when building the lines, then the account needs login; an expired block is ok again", () => {
    const backends = twoAccounts();
    const record = (
      account: string,
      backendId: string,
      blockedUntil: number,
      blockReason: "usage_limit" | "needs_login",
    ) => ({
      account,
      backendId,
      blockedUntil,
      blockReason,
      blockedAt: 0,
      blockIdentity: null,
      lastAnsweredAt: null,
      lastFailure: null,
      updatedAt: 0,
    });

    const checks = backendDoctorChecks({
      backends,
      running: "running",
      approvedWaitsRestart: false,
      pending: null,
      states: [
        record(HOME_ACCOUNT_LABEL, "claude-1", clock.now() + 60_000, "needs_login"),
        record(
          accountOf({
            id: "claude-2",
            kind: "claude-cli",
            configDir: account2,
            classes: ["assistant-turn", "aux-no-tools"],
          }),
          "claude-2",
          clock.now() - 1,
          "usage_limit",
        ),
      ],
      login: new Map(),
      now: clock.now(),
    });

    expect(checks.map((check) => check.status)).toEqual(["warn", "ok"]);
    expect(checks[0]?.fix).toBe("Run `claude auth login`.");
  });
});

describe("wa doctor: assistant backends, review fixes", () => {
  it("(item 6) Given an account folder with spaces, double and single quotes, when it needs login, then the copyable command gives the shell exactly that folder", async () => {
    const odd = join(root, `Contas "A" e 'B' $HOME`, "claude 2");
    const backends = queue([{ id: "claude-1" }, { id: "claude-2", configDir: odd }]);
    await approve(backends);
    loggedIn();

    const checks = await doctor(backends);

    expect(checks[1]).toMatchObject({ status: "warn", detail: "needs login; skipped until it is logged in" });
    expect(shellValueOf(checks[1]?.fix)).toBe(odd);
  });

  it("(item 9) Given config.json gained a second account that was never approved, when the doctor runs, then the operational lines are the running queue and a separate line says the proposal needs the authenticator code", async () => {
    await approve(queue([{ id: "claude-1" }]));
    loggedIn();

    const checks = await doctor(twoAccounts());

    expect(checks.map((check) => check.name)).toEqual([
      "Assistant backend claude-1",
      "Assistant backends (proposed)",
    ]);
    expect(checks[1]).toMatchObject({
      status: "warn",
      detail:
        "config.json proposes a different queue: it adds an account or changes a folder, which needs the authenticator code; until then the approved queue stays",
    });
    expect(checks.map((check) => `${check.detail} ${check.fix ?? ""}`).join("\n")).not.toContain(account2);
  });

  it("(item 9) Given config.json only removes an account from the approved queue, when the doctor runs, then the proposed line says it needs no code and runs after a restart", async () => {
    await approve(twoAccounts());
    loggedIn();

    const checks = await doctor(queue([{ id: "claude-1" }]));

    expect(checks.map((check) => check.name)).toEqual([
      "Assistant backend claude-1",
      "Assistant backend claude-2",
      "Assistant backends (proposed)",
    ]);
    expect(checks[2]?.detail).toBe(
      "config.json proposes a different queue that needs no code: the daemon approves it when it reloads config.json and runs it after a restart",
    );
  });

  it("(item 9) Given no approved snapshot, when the doctor runs, then the approved queue is the default one and the configured one is proposed", async () => {
    loggedIn();

    const checks = await doctor(twoAccounts());

    expect(checks.map((check) => [check.name, check.status])).toEqual([
      ["Assistant backend claude-1", "ok"],
      ["Assistant backends (proposed)", "warn"],
    ]);
  });

  it("(item 9) Given every account blocked, when the doctor runs, then the blocked line does not promise that another one answers", async () => {
    const backends = twoAccounts();
    await approve(backends);
    const until = clock.now() + 60 * 60_000;
    for (const spec of backends) blockAccount(spec, until);
    loggedIn();

    const checks = await doctor(backends);

    const hhmm = formatLocal(until, clock.now());
    expect(checks.map((check) => check.detail)).toEqual([
      `blocked until ${hhmm} (usage limit); no other account in the queue answers meanwhile; dev sessions wait until then`,
      `blocked until ${hhmm} (usage limit); no other account in the queue answers meanwhile`,
    ]);
  });

  it("(item 9) Given account 1 blocked and account 2 without login, when the doctor runs, then the blocked line says no other account answers meanwhile", async () => {
    const backends = twoAccounts();
    await approve(backends);
    blockAccount(backends[0] as BackendSpec, clock.now() + 60 * 60_000);
    fake.setScenario({
      steps: [{ raw: '{"loggedIn":true}' }],
      byConfigDir: { [account2]: [{ raw: '{"loggedIn":false}' }] },
    });

    const checks = await doctor(backends);

    expect(checks[0]?.detail).toContain("no other account in the queue answers meanwhile");
  });

  it("(B) Given account 2 at the usage limit with no reset time, when the doctor runs, then the line says so with the recheck time and who answers meanwhile", async () => {
    const backends = twoAccounts();
    await approve(backends);
    const store = new SqliteAgentStore({ path: join(stateDir, "agent.sqlite"), clock });
    const recheck = clock.now() + 10 * 60_000;
    store.backends.recordBlock(
      { account: accountOf(backends[1] as BackendSpec), backendId: "claude-2" },
      { reason: "usage_limit_no_reset", until: recheck, failure: "usage_limit" },
    );
    store.close();
    loggedIn();

    const checks = await doctor(backends);

    expect(checks[1]).toMatchObject({
      status: "warn",
      detail: `at the usage limit with no reset time given; tried again after ${formatLocal(recheck, clock.now())}; claude-1 answers meanwhile`,
    });
  });
});

describe("wa doctor: running, approved and proposed queues", () => {
  it("(F) Given the daemon running two accounts and an approved queue with one (reloaded, not restarted), when the doctor runs, then the lines are the running queue and a line says the approved one waits for a restart", async () => {
    await approve(queue([{ id: "claude-1" }]));
    loggedIn();

    const checks = await doctor(queue([{ id: "claude-1" }]), [], {
      state: "running",
      backends: twoAccounts(),
    });

    expect(checks.map((check) => [check.name, check.status])).toEqual([
      ["Assistant backend claude-1", "ok"],
      ["Assistant backend claude-2", "ok"],
      ["Assistant backends (approved, waiting for restart)", "warn"],
    ]);
    expect(checks[2]?.detail).toBe(
      "an approved queue differs from the running one: it takes effect when the daemon restarts",
    );
  });

  it("(F) Given the assistant not running and config.json with a second account never approved, when the doctor runs, then the lines are the default queue it starts with, a line says it is not running and the proposal needs the code", async () => {
    loggedIn();

    const checks = await doctor(twoAccounts(), [], { state: "not_running" });

    expect(checks.map((check) => [check.name, check.status, check.detail])).toEqual([
      ["Assistant backend claude-1", "ok", "ok (serves assistant-turn, aux-no-tools, dev sessions)"],
      [
        "Assistant backends (running)",
        "ok",
        "the assistant is not running; the lines above are the approved queue it starts with",
      ],
      [
        "Assistant backends (proposed)",
        "warn",
        "config.json proposes a different queue: it adds an account or changes a folder, which needs the authenticator code; until then the approved queue stays",
      ],
    ]);
  });

  it("(F) Given the daemon down, running without the route or running without the assistant, when asking which queue runs, then the answer is not running, unknown or not running", async () => {
    const reply =
      (running: BackendSpec[] | null) =>
      async <T>() =>
        ({ running }) as T;
    const fails = async <T>(): Promise<T> => {
      throw new Error("unknown method");
    };

    expect(await queryRunningBackends({ daemonRunning: async () => false, callModule: fails })).toEqual({
      state: "not_running",
    });
    expect(await queryRunningBackends({ daemonRunning: async () => true, callModule: fails })).toEqual({
      state: "unknown",
    });
    expect(await queryRunningBackends({ daemonRunning: async () => true, callModule: reply(null) })).toEqual({
      state: "not_running",
    });
    expect(
      await queryRunningBackends({ daemonRunning: async () => true, callModule: reply(twoAccounts()) }),
    ).toEqual({ state: "running", backends: twoAccounts() });
  });
});

describe("wa doctor: agent-cli backend", () => {
  const withCursor = (agentWs: string) =>
    queue([
      { id: "claude-1" },
      { id: "cursor-agent", kind: "agent-cli", workDir: agentWs, classes: ["aux-no-tools"] },
    ]);

  const fakeAgentExec =
    (loggedIn: boolean): ExecText =>
    (_command, args) =>
      Promise.resolve(
        args[0] === "status" ? (loggedIn ? "✓ Logged in as owner@example.com" : "Not logged in") : "",
      );

  it("Given agent-cli not logged in, when the doctor runs, then the line needs login with agent login", async () => {
    const agentWs = join(root, "cursor-workspace");
    const queueCursor = withCursor(agentWs);
    await approve(queueCursor);
    const checks = await runBackendDoctor({
      stateDir,
      configured: queueCursor,
      running: { state: "running", backends: queueCursor },
      command: "/usr/local/bin/claude",
      agentCommand: "/usr/local/bin/agent",
      home: root,
      exec: fakeAgentExec(false),
      now: clock.now(),
    });
    const cursor = checks.find((c) => c.name === "Assistant backend cursor-agent");
    expect(cursor).toMatchObject({
      status: "warn",
      detail: "needs login; skipped until it is logged in",
      fix: "Run `agent login`.",
    });
  });
});

describe("wa doctor: last-resort fallback", () => {
  const stateOf = (account: string, backendId: string, blockedUntil: number) => ({
    account,
    backendId,
    blockedUntil,
    blockReason: "usage_limit" as const,
    blockedAt: 0,
    blockIdentity: null,
    lastAnsweredAt: null,
    lastFailure: null,
    updatedAt: 0,
  });
  const withGrok = () =>
    queue([
      { id: "claude-1" },
      { id: "claude-2", configDir: account2 },
      { id: "grok", kind: "ninerouter", model: "bzl/grok-4.3", lastResort: true },
    ]);
  const lines = (checks: ReturnType<typeof backendDoctorChecks>) =>
    checks.filter((check) => check.name === "Assistant last-resort fallback grok");

  it("Given a queue without a last-resort entry, When building the lines, Then there is no fallback line", () => {
    const checks = backendDoctorChecks({
      backends: twoAccounts(),
      running: "running",
      approvedWaitsRestart: false,
      pending: null,
      states: [],
      login: new Map(),
      now: clock.now(),
    });

    expect(checks.some((check) => check.name.includes("last-resort"))).toBe(false);
  });

  it("Given Claude free and the key present, When building the lines, Then the fallback is armed, idle, and says what it does not serve", () => {
    const [line] = lines(
      backendDoctorChecks({
        backends: withGrok(),
        running: "running",
        approvedWaitsRestart: false,
        pending: null,
        states: [],
        login: new Map([["grok", { loggedIn: true }]]),
        now: clock.now(),
      }),
    );

    expect(line?.status).toBe("ok");
    expect(line?.detail).toContain("armed (model bzl/grok-4.3)");
    expect(line?.detail).toContain("0 of 2 other entries out, so it stays idle now");
    expect(line?.detail).toContain("does not serve images, groups, dev sessions");
  });

  it("Given both Claude accounts out for hours, When building the lines, Then the fallback would answer now", () => {
    const backends = withGrok();
    const out = clock.now() + 5 * 3_600_000;
    const [line] = lines(
      backendDoctorChecks({
        backends,
        running: "running",
        approvedWaitsRestart: false,
        pending: null,
        states: [stateOf(HOME_ACCOUNT_LABEL, "claude-1", out), stateOf(account2, "claude-2", out)],
        login: new Map(),
        now: clock.now(),
      }),
    );

    expect(line?.detail).toContain("2 of 2 other entries out, so it would answer now");
  });

  it("Given the key is missing, When building the lines, Then the fallback is not armed and the fix is the key command", () => {
    const [line] = lines(
      backendDoctorChecks({
        backends: withGrok(),
        running: "running",
        approvedWaitsRestart: false,
        pending: null,
        states: [],
        login: new Map([["grok", { loggedIn: false }]]),
        now: clock.now(),
      }),
    );

    expect(line).toMatchObject({ status: "warn", fix: "Run `wa 9router key set`." });
    expect(line?.detail).toContain("not armed");
  });
});
