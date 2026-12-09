import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BackendQueue, BackendRouter, createClaudeCliRouter } from "../../../src/agent/backends/index.js";
import { NEEDS_LOGIN_RECHECK_MS, USAGE_LIMIT_RECHECK_MS } from "../../../src/agent/backends/queue.js";
import type { RunnerRequest } from "../../../src/agent/runner/claude-runner.js";
import { SpawnClaudeRunner } from "../../../src/agent/runner/claude-runner.js";
import { buildAssistantProfile, buildDelegatedProfile } from "../../../src/agent/runner/launch-profile.js";
import {
  BACKEND_SESSION_TTL_MS,
  type BackendBlockReason,
  SqliteAgentStore,
} from "../../../src/agent/store/agent-store.js";
import type { ClaudeRunResult, LaunchProfile } from "../../../src/core/agent-ports.js";
import {
  accountOf,
  HOME_ACCOUNT_LABEL,
  parseAssistantConfig,
} from "../../../src/policy/assistant-config-schema.js";
import { ev, FakeClaudeProcess, type FakeStep, scenarios } from "../../helpers/fake-claude-runner.js";
import { FakeClock } from "../../helpers/fake-clock.js";

const SESSION = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const LIMITS = { wallClockMs: 10_000, idleMs: 5_000, maxTurns: 7, maxBudgetUsd: null };
const WA_SERVER = { command: "/bin/wa-mcp", args: ["--profile", "assistant"], env: {} };
/** Epoch seconds, like Claude's `resetsAt`. */
const RESETS_AT_SEC = 1_800_003_600;

let fake: FakeClaudeProcess;
let root: string;
let cwd: string;
let runtimeDir: string;
let account2: string;
let clock: FakeClock;
let store: SqliteAgentStore;

beforeEach(() => {
  fake = new FakeClaudeProcess();
  root = mkdtempSync(join(tmpdir(), "backend-router-"));
  cwd = join(root, "cwd");
  runtimeDir = join(root, "runtime");
  account2 = join(root, "account-2");
  for (const dir of [cwd, runtimeDir, account2]) mkdirSync(dir);
  clock = new FakeClock();
  store = new SqliteAgentStore({ path: ":memory:", clock });
});
afterEach(() => {
  store.close();
  fake.cleanup();
  rmSync(root, { recursive: true, force: true });
});

function assistantProfile(extraEnv: Record<string, string> = {}): LaunchProfile {
  return buildAssistantProfile({
    home: "/home/owner",
    stateDir: "/home/owner/.wa-agent",
    workspaceDir: cwd,
    parentEnv: { PATH: process.env.PATH ?? "", HOME: "/home/owner" },
    extraEnv: { ...fake.env, ...extraEnv },
    model: "sonnet",
    allowedTools: ["mcp__wa__wa_chats_list"],
  });
}

function request(over: Partial<RunnerRequest> = {}): RunnerRequest {
  return {
    runId: "run-1",
    prompt: "turn prompt",
    sessionId: SESSION,
    resume: false,
    cwd,
    profile: assistantProfile(),
    mcpConfig: { wa: WA_SERVER },
    signal: new AbortController().signal,
    limits: LIMITS,
    ...over,
  };
}

const HOME = HOME_ACCOUNT_LABEL;

/** Blocks the account (identity `account`) as an earlier run would have. */
function block(
  account: string,
  backendId: string,
  until: number,
  reason: BackendBlockReason = "usage_limit",
) {
  store.backends.recordBlock({ account, backendId }, { reason, until, failure: reason });
}

/** The account answered the main conversation just now. */
function answered(account: string, backendId: string): void {
  store.backends.recordSuccess({ account, backendId }, { startedAt: clock.now(), answeredMain: true });
}

/** Two-account queue: the `~/.claude` one first, then the `account2` folder. */
const twoAccounts = () => [{ id: "claude-1" }, { id: "claude-2", configDir: account2 }];

/** Absent `backends` (`undefined`) = the configuration default. */
function router(backends: unknown) {
  const specs = parseAssistantConfig({ backends }).backends;
  return createClaudeCliRouter({
    specs: () => specs,
    state: store.backends,
    clock,
    runner: { ...fake.runnerOptions(), clock, runtimeDir, killGraceMs: 300 },
  });
}

/** The `~/.claude` account uses `steps`; the `account2` folder uses `byConfigDir`. */
function accounts(
  home: { steps: FakeStep[] },
  second: { steps: FakeStep[] } = scenarios.success("from 2"),
): void {
  fake.setScenario({ steps: home.steps, byConfigDir: { [account2]: second.steps } });
}

describe("BackendRouter: the default queue is today's behavior", () => {
  it("Given the default config (one account, ~/.claude), when a turn runs, then the child gets no CLAUDE_CONFIG_DIR and the result equals the plain runner's", async () => {
    fake.setScenario(scenarios.success("pong", 0.01));
    const routed = await router(undefined).run(request());
    const routedRecord = fake.record();

    const plain = await new SpawnClaudeRunner({ ...fake.runnerOptions(), clock, runtimeDir }).run(request());

    expect(routedRecord.configDir).toBeNull();
    expect(routedRecord.envKeys).not.toContain("CLAUDE_CONFIG_DIR");
    expect(fake.record().envKeys).toEqual(routedRecord.envKeys);
    const { backendId, ...rest } = routed;
    expect(backendId).toBe("claude-1");
    expect(rest).toEqual(plain);
    expect(routed.backendSwitch).toBeUndefined();
  });

  it("Given the default config, when the only account hits the usage limit, then the failure passes through with its reset time and the account is blocked until then", async () => {
    fake.setScenario(scenarios.usageLimit(RESETS_AT_SEC));

    const result = await router(undefined).run(request());

    expect(result).toMatchObject({ ok: false, failure: "usage_limit", usageLimitResetsAt: RESETS_AT_SEC });
    expect(store.backends.get(HOME)).toMatchObject({
      blockedUntil: RESETS_AT_SEC * 1000,
      blockReason: "usage_limit",
    });
    expect(fake.spawns()).toHaveLength(1);
  });
});

describe("BackendRouter: failover between accounts", () => {
  it("(a) Given account 1 hits the usage limit, when a turn runs, then account 2 answers the same prompt and the result says who was skipped and until when", async () => {
    accounts(scenarios.usageLimit(RESETS_AT_SEC));

    const result = await router(twoAccounts()).run(
      request({ mainConversation: { restartPrompt: () => "restart prompt" } }),
    );

    expect(result).toMatchObject({ ok: true, text: "from 2", backendId: "claude-2" });
    expect(result.backendSwitch).toEqual({
      fromId: null,
      reason: "skipped",
      skipped: [{ backendId: "claude-1", reason: "usage_limit", until: RESETS_AT_SEC * 1000 }],
    });
    expect(fake.spawns().map((spawn) => [spawn.configDir, spawn.stdin])).toEqual([
      [null, "turn prompt"],
      [account2, "turn prompt"],
    ]);
    expect(store.backends.get(HOME)?.blockReason).toBe("usage_limit");
    expect(store.backends.ownerOf(SESSION)).toBe(account2);
  });

  it("(a) Given account 1 blocked and the conversation it owns, when the next turn resumes it, then account 2 starts a new conversation with the daemon-built prompt (never --resume of the other account)", async () => {
    store.backends.bindSession(SESSION, HOME);
    answered(HOME, "claude-1");
    clock.advance(1000);
    block(HOME, "claude-1", clock.now() + 3_600_000);
    accounts(scenarios.success("never"));
    let restarts = 0;

    const result = await router(twoAccounts()).run(
      request({
        resume: true,
        previousCostUsdTotal: 0.5,
        mainConversation: { restartPrompt: () => "history + memory + turn", onRestart: () => restarts++ },
      }),
    );

    const [spawn] = fake.spawns();
    expect(fake.spawns()).toHaveLength(1);
    expect(spawn).toMatchObject({ configDir: account2, resume: false, stdin: "history + memory + turn" });
    expect(spawn?.sessionId).not.toBe(SESSION);
    expect(restarts).toBe(1);
    expect(result).toMatchObject({ ok: true, backendId: "claude-2", conversationRestarted: true });
    expect(result.sessionId).toBe(spawn?.sessionId);
    expect(result.backendSwitch).toMatchObject({ fromId: "claude-1", reason: "skipped" });
    expect(store.backends.ownerOf(result.sessionId)).toBe(account2);
  });

  it("Given the conversation is owned by account 2, when the next turn resumes it, then account 2 keeps it (the owner goes first)", async () => {
    store.backends.bindSession(SESSION, account2);
    answered(account2, "claude-2");
    accounts(scenarios.success("from 1"));

    const result = await router(twoAccounts()).run(
      request({ resume: true, mainConversation: { restartPrompt: () => "restart" } }),
    );

    expect(result).toMatchObject({ ok: true, text: "from 2", backendId: "claude-2" });
    expect(result.conversationRestarted).toBeUndefined();
    expect(result.backendSwitch).toBeUndefined();
    expect(fake.spawns()).toEqual([
      expect.objectContaining({ configDir: account2, resume: true, sessionId: SESSION }),
    ]);
  });

  it("Given a resumed run that is not the main conversation, when its owner is blocked, then it does not move to another account", async () => {
    store.backends.bindSession(SESSION, HOME);
    block(HOME, "claude-1", clock.now() + 60_000);
    accounts(scenarios.success("never"));

    const result = await router(twoAccounts()).run(request({ resume: true }));

    expect(result).toMatchObject({ ok: false, failure: "usage_limit" });
    expect(fake.spawns()).toEqual([]);
  });

  it("Given account 1 hits the usage limit after running a tool, when the turn ends, then it does not move to account 2 (the action could repeat)", async () => {
    accounts({
      steps: [
        ev.init(),
        ev.toolUse("tu_1", "mcp__wa__wa_send_text", { to: "x" }),
        ev.rateLimit("rejected", RESETS_AT_SEC),
        ev.result({ is_error: true, result: "5-hour limit reached", api_error_status: 429 }),
        { exit: 1 },
      ],
    });

    const result = await router(twoAccounts()).run(
      request({ mainConversation: { restartPrompt: () => "restart" } }),
    );

    expect(result).toMatchObject({ ok: false, failure: "usage_limit", backendId: "claude-1" });
    expect(fake.spawns()).toHaveLength(1);
    expect(store.backends.get(HOME)?.blockReason).toBe("usage_limit");
  });

  it("(b) Given every account blocked, when a turn runs, then nothing is spawned and the failure is the usage limit with the earliest reset", async () => {
    block(HOME, "claude-1", clock.now() + 7_200_000);
    block(account2, "claude-2", clock.now() + 3_600_000);
    accounts(scenarios.success("never"));

    const result = await router(twoAccounts()).run(
      request({ mainConversation: { restartPrompt: () => "restart" } }),
    );

    expect(result).toMatchObject({
      ok: false,
      failure: "usage_limit",
      usageLimitResetsAt: Math.ceil((clock.now() + 3_600_000) / 1000),
    });
    expect(fake.spawns()).toEqual([]);
  });

  it("(b) Given both accounts hit the usage limit in the same turn, when it ends, then both are blocked and the failure carries the earliest reset", async () => {
    accounts(scenarios.usageLimit(RESETS_AT_SEC + 600), scenarios.usageLimit(RESETS_AT_SEC));

    const result = await router(twoAccounts()).run(
      request({ mainConversation: { restartPrompt: () => "restart" } }),
    );

    expect(result).toMatchObject({ ok: false, failure: "usage_limit", usageLimitResetsAt: RESETS_AT_SEC });
    expect(fake.spawns()).toHaveLength(2);
    expect(store.backends.get(HOME)?.blockedUntil).toBe((RESETS_AT_SEC + 600) * 1000);
    expect(store.backends.get(account2)?.blockedUntil).toBe(RESETS_AT_SEC * 1000);
  });
});

describe("BackendRouter: accounts without login", () => {
  it("(e) Given account 1 fails with not logged in, when a turn runs, then account 2 answers and account 1 goes to the end of the queue for a while", async () => {
    accounts(scenarios.authFailure());

    const result = await router(twoAccounts()).run(
      request({ mainConversation: { restartPrompt: () => "restart" } }),
    );

    expect(result).toMatchObject({ ok: true, text: "from 2", backendId: "claude-2" });
    expect(result.backendSwitch?.skipped).toEqual([
      { backendId: "claude-1", reason: "needs_login", until: null },
    ]);
    expect(store.backends.get(HOME)).toMatchObject({
      blockReason: "needs_login",
      blockedUntil: clock.now() + NEEDS_LOGIN_RECHECK_MS,
    });
  });

  it("(e) Given the first account in the queue is not logged in, when a turn runs, then the next one answers and the skip is reported as missing login", async () => {
    accounts(scenarios.success("from 1"), scenarios.authFailure());

    const result = await router([{ id: "claude-2", configDir: account2 }, { id: "claude-1" }]).run(
      request({ mainConversation: { restartPrompt: () => "restart" } }),
    );

    expect(result).toMatchObject({ ok: true, text: "from 1", backendId: "claude-1" });
    expect(result.backendSwitch?.skipped).toEqual([
      { backendId: "claude-2", reason: "needs_login", until: null },
    ]);
    expect(store.backends.get(account2)).toMatchObject({
      blockReason: "needs_login",
      blockedUntil: clock.now() + NEEDS_LOGIN_RECHECK_MS,
    });
  });

  it("(e) Given an account marked as needing login, when the next turn runs, then it goes to the end of the queue and is not spawned while another answers", async () => {
    block(account2, "claude-2", clock.now() + NEEDS_LOGIN_RECHECK_MS, "needs_login");
    accounts(scenarios.success("from 1"), scenarios.success("never"));

    const result = await router([{ id: "claude-2", configDir: account2 }, { id: "claude-1" }]).run(
      request({ mainConversation: { restartPrompt: () => "restart" } }),
    );

    expect(result).toMatchObject({ ok: true, backendId: "claude-1" });
    expect(fake.spawns().map((spawn) => spawn.configDir)).toEqual([null]);
  });

  it("(e) Given an account whose folder does not exist, when a turn runs, then it is skipped without spawning and marked as needing login", async () => {
    const missing = join(root, "never-created");
    accounts(scenarios.success("from 1"));

    const result = await router([{ id: "claude-x", configDir: missing }, { id: "claude-1" }]).run(
      request({ mainConversation: { restartPrompt: () => "restart" } }),
    );

    expect(result).toMatchObject({ ok: true, backendId: "claude-1" });
    expect(fake.spawns().map((spawn) => spawn.configDir)).toEqual([null]);
    expect(store.backends.get(missing)?.blockReason).toBe("needs_login");
  });
});

describe("BackendRouter: dev sessions never change owner", () => {
  function devRequest(): RunnerRequest {
    const profile = buildDelegatedProfile({
      home: "/home/owner",
      stateDir: "/home/owner/.wa-agent",
      parentEnv: { PATH: process.env.PATH ?? "" },
      extraEnv: fake.env,
      model: "sonnet",
      sessionCwd: cwd,
      mode: "readonly",
    });
    const { mcpConfig: _none, ...rest } = request({ profile, resume: true });
    return rest;
  }

  it("(c) Given the ~/.claude account blocked, when a dev session runs, then nothing is spawned, it does not move to account 2, and the failure carries the reset", async () => {
    block(HOME, "claude-1", clock.now() + 3_600_000);
    accounts(scenarios.success("never"), scenarios.success("never"));

    const result = await router(twoAccounts()).run(devRequest());

    expect(result).toMatchObject({
      ok: false,
      failure: "usage_limit",
      usageLimitResetsAt: Math.ceil((clock.now() + 3_600_000) / 1000),
    });
    expect(fake.spawns()).toEqual([]);
  });

  it("(c) Given a dev session that hits the usage limit, when it ends, then the failure passes through and account 2 is never tried", async () => {
    accounts(scenarios.usageLimit(RESETS_AT_SEC), scenarios.success("never"));

    const result = await router(twoAccounts()).run(devRequest());

    expect(result).toMatchObject({ ok: false, failure: "usage_limit", backendId: "claude-1" });
    expect(fake.spawns().map((spawn) => spawn.configDir)).toEqual([null]);
    expect(store.backends.get(HOME)?.blockReason).toBe("usage_limit");
  });
});

describe("BackendRouter: CLAUDE_CONFIG_DIR comes only from the chosen account", () => {
  it("(d) Given CLAUDE_CONFIG_DIR in extraEnv, when the ~/.claude account runs, then the child does not get it", async () => {
    fake.setScenario(scenarios.success());

    await router(undefined).run(
      request({ profile: assistantProfile({ CLAUDE_CONFIG_DIR: "/tmp/elsewhere" }) }),
    );

    expect(fake.record().envKeys).not.toContain("CLAUDE_CONFIG_DIR");
  });

  it("(d) Given CLAUDE_CONFIG_DIR injected in the built profile, when account 2 runs, then the child gets account 2's folder", async () => {
    block(HOME, "claude-1", clock.now() + 60_000);
    accounts(scenarios.success("never"));
    const built = assistantProfile();
    const tampered: LaunchProfile = { ...built, env: { ...built.env, CLAUDE_CONFIG_DIR: "/tmp/elsewhere" } };

    const result: ClaudeRunResult = await router(twoAccounts()).run(request({ profile: tampered }));

    expect(result.ok).toBe(true);
    expect(fake.record().configDir).toBe(account2);
  });
});

describe("BackendRouter: a conversation only resumes on the account that opened it (item 2)", () => {
  it("Given a conversation opened by account 2, when its id is renamed in the queue (same folder), then it still resumes with --resume on that folder", async () => {
    store.backends.bindSession(SESSION, account2);
    answered(account2, "claude-2");
    accounts(scenarios.success("from 1"));

    const result = await router([{ id: "claude-1" }, { id: "account-b", configDir: account2 }]).run(
      request({ resume: true, mainConversation: { restartPrompt: () => "restart" } }),
    );

    expect(result).toMatchObject({ ok: true, text: "from 2", backendId: "account-b" });
    expect(result.conversationRestarted).toBeUndefined();
    expect(result.backendSwitch).toBeUndefined();
    expect(fake.spawns()).toEqual([
      expect.objectContaining({ configDir: account2, resume: true, sessionId: SESSION }),
    ]);
  });

  it("Given a conversation opened by account 2, when the id claude-2 is reused for another folder, then no account gets --resume of the old id and the main conversation restarts with the daemon context", async () => {
    store.backends.bindSession(SESSION, account2);
    answered(account2, "claude-2");
    const other = join(root, "account-3");
    mkdirSync(other);
    fake.setScenario({
      steps: scenarios.success("from 1").steps,
      byConfigDir: { [other]: scenarios.success("from 3").steps },
    });

    const result = await router([{ id: "claude-2", configDir: other }, { id: "claude-1" }]).run(
      request({ resume: true, mainConversation: { restartPrompt: () => "daemon context" } }),
    );

    expect(fake.spawns()).toHaveLength(1);
    expect(fake.spawns()[0]).toMatchObject({ configDir: other, resume: false, stdin: "daemon context" });
    expect(fake.spawns()[0]?.sessionId).not.toBe(SESSION);
    expect(result).toMatchObject({ ok: true, backendId: "claude-2", conversationRestarted: true });
    expect(result.backendSwitch).toMatchObject({ fromId: "claude-2", reason: "left_queue" });
  });

  it("Given a resumed conversation that no account registered, when the main conversation runs, then it is never resumed: it restarts with the daemon context", async () => {
    accounts(scenarios.success("from 1"));

    const result = await router(twoAccounts()).run(
      request({ resume: true, mainConversation: { restartPrompt: () => "daemon context" } }),
    );

    expect(fake.spawns()).toEqual([
      expect.objectContaining({ configDir: null, resume: false, stdin: "daemon context" }),
    ]);
    expect(result).toMatchObject({ ok: true, conversationRestarted: true });
  });

  it("(A) Given a conversation owned by account 2 and 90 days with no write since, when the main conversation is first resumed, then no account gets --resume: it restarts with the daemon context", async () => {
    store.backends.bindSession(
      SESSION,
      accountOf({
        id: "claude-2",
        kind: "claude-cli",
        configDir: account2,
        classes: ["assistant-turn", "aux-no-tools"],
      }),
    );
    clock.advance(BACKEND_SESSION_TTL_MS + 1);
    accounts(scenarios.success("from 1"), scenarios.success("from 2"));

    const result = await router(twoAccounts()).run(
      request({ resume: true, mainConversation: { restartPrompt: () => "daemon context" } }),
    );

    expect(fake.spawns()).toEqual([
      expect.objectContaining({ configDir: null, resume: false, stdin: "daemon context" }),
    ]);
    expect(result).toMatchObject({ ok: true, conversationRestarted: true });
  });

  it("Given a resumed run that is not the main conversation and no account registered it, when it runs, then nothing is spawned", async () => {
    accounts(scenarios.success("never"));

    const result = await router(twoAccounts()).run(request({ resume: true }));

    expect(result.ok).toBe(false);
    expect(fake.spawns()).toEqual([]);
  });
});

describe("BackendRouter: after a tool ran, the whole turn stays on that account (item 3)", () => {
  const toolThenCrash = {
    steps: [ev.init(), ev.toolUse("tu_1", "mcp__wa__wa_send_text", { to: "x" }), { exit: 1 }] as FakeStep[],
  };

  it("Given account 2 ran a tool and the attempt failed, when a recovery of the same turn runs with account 1 free again, then it runs on account 2 only", async () => {
    block(HOME, "claude-1", clock.now() + 1000);
    accounts(scenarios.success("never"), toolThenCrash);
    const turn = { account: null, ranTools: false };
    const routed = router(twoAccounts());
    const main = { restartPrompt: () => "restart" };

    const first = await routed.run(request({ mainConversation: main, turn }));
    clock.advance(2000);
    fake.setScenario({
      steps: scenarios.success("never").steps,
      byConfigDir: { [account2]: scenarios.success("recovered on 2").steps },
    });
    const recovery = await routed.run(
      request({ sessionId: "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee", mainConversation: main, turn }),
    );

    expect(first).toMatchObject({ ok: false, backendId: "claude-2" });
    expect(turn).toEqual({ account: account2, ranTools: true });
    expect(recovery).toMatchObject({ ok: true, text: "recovered on 2", backendId: "claude-2" });
    expect(fake.spawns().map((spawn) => spawn.configDir)).toEqual([account2, account2]);
  });

  it("Given account 2 ran a tool in this turn and is now blocked, when the recovery runs, then it does not move to account 1 (nothing is spawned)", async () => {
    accounts(scenarios.success("never"), scenarios.success("never"));
    block(account2, "claude-2", clock.now() + 60_000);
    const turn = { account: account2, ranTools: true };

    const result = await router(twoAccounts()).run(
      request({ mainConversation: { restartPrompt: () => "restart" }, turn }),
    );

    expect(result).toMatchObject({ ok: false, failure: "usage_limit" });
    expect(fake.spawns()).toEqual([]);
  });

  it("Given no tool ran yet in the turn, when the recovery runs, then the queue order applies again", async () => {
    accounts(scenarios.success("from 1"));
    const turn = { account: account2, ranTools: false };

    const result = await router(twoAccounts()).run(
      request({ mainConversation: { restartPrompt: () => "restart" }, turn }),
    );

    expect(result).toMatchObject({ ok: true, backendId: "claude-1" });
    expect(turn.account).toBe(HOME);
  });
});

/** Router with scripted accounts: each account runs the given function (the test controls what happens during the run). */
function scripted(
  backends: unknown,
  scripts: Record<string, (req: RunnerRequest) => Promise<ClaudeRunResult>>,
): { router: BackendRouter; calls: string[] } {
  const specs = parseAssistantConfig({ backends }).backends;
  const calls: string[] = [];
  return {
    calls,
    router: new BackendRouter({
      queue: new BackendQueue({ specs: () => specs, state: store.backends, clock }),
      state: store.backends,
      clock,
      createBackend: (spec) => ({
        run: (req) => {
          calls.push(spec.id);
          const script = scripts[spec.id];
          if (!script) throw new Error(`no script for ${spec.id}`);
          return script(req);
        },
      }),
    }),
  };
}

function okResult(req: RunnerRequest, over: Partial<ClaudeRunResult> = {}): ClaudeRunResult {
  return {
    ok: true,
    text: "ok",
    sessionId: req.sessionId,
    numTurns: 1,
    costUsdDelta: 0.01,
    costUsdTotal: 0.01,
    permissionDenials: [],
    ...over,
  };
}

function limitResult(req: RunnerRequest, over: Partial<ClaudeRunResult> = {}): ClaudeRunResult {
  return {
    ...okResult(req, over),
    ok: false,
    text: "",
    failure: "usage_limit",
    usageLimitResetsAt: RESETS_AT_SEC,
    ...over,
  };
}

describe("BackendRouter: runs in parallel on the same account (item 5)", () => {
  it("Given an attempt in flight on account 1, when another run blocks account 1 meanwhile, then the success does not clear the newer block", async () => {
    const { router: routed } = scripted(undefined, {
      "claude-1": async (req) => {
        clock.advance(10);
        block(HOME, "claude-1", clock.now() + 3_600_000);
        clock.advance(10);
        return okResult(req);
      },
    });

    const result = await routed.run(request());

    expect(result.ok).toBe(true);
    expect(store.backends.get(HOME)).toMatchObject({
      blockReason: "usage_limit",
      blockedUntil: clock.now() - 10 + 3_600_000,
    });
  });

  it("Given a block written before the attempt started, when the attempt succeeds, then the block is cleared", async () => {
    block(HOME, "claude-1", clock.now() + 1000);
    clock.advance(2000);
    accounts(scenarios.success("from 1"));

    await router(undefined).run(request());

    expect(store.backends.get(HOME)).toMatchObject({
      blockReason: null,
      blockedUntil: null,
      lastFailure: null,
    });
  });

  it("Given account 1 hits the limit and another run blocks account 2 meanwhile, when the router moves on, then it rereads the block and does not spawn account 2", async () => {
    const { router: routed, calls } = scripted(twoAccounts(), {
      "claude-1": async (req) => {
        block(account2, "claude-2", clock.now() + 600_000);
        return limitResult(req);
      },
      "claude-2": async (req) => okResult(req),
    });

    const result = await routed.run(request({ mainConversation: { restartPrompt: () => "restart" } }));

    expect(calls).toEqual(["claude-1"]);
    expect(result).toMatchObject({
      ok: false,
      failure: "usage_limit",
      usageLimitResetsAt: Math.ceil((clock.now() + 600_000) / 1000),
    });
  });
});

describe("BackendRouter: the cost of every attempt counts (item 8)", () => {
  it("Given account 1 costs something and hits the limit, when account 2 answers, then the delta sums both attempts and the total is account 2's session", async () => {
    const { router: routed } = scripted(twoAccounts(), {
      "claude-1": async (req) => limitResult(req, { costUsdDelta: 0.02, costUsdTotal: 0.42 }),
      "claude-2": async (req) => okResult(req, { costUsdDelta: 0.03, costUsdTotal: 0.03 }),
    });

    const result = await routed.run(request({ mainConversation: { restartPrompt: () => "restart" } }));

    expect(result.costUsdDelta).toBeCloseTo(0.05, 10);
    expect(result.costUsdTotal).toBe(0.03);
  });

  it("Given both accounts cost something and hit the limit, when nothing answers, then the failure still carries the sum", async () => {
    const { router: routed } = scripted(twoAccounts(), {
      "claude-1": async (req) => limitResult(req, { costUsdDelta: 0.02 }),
      "claude-2": async (req) => limitResult(req, { costUsdDelta: 0.04 }),
    });

    const result = await routed.run(request({ mainConversation: { restartPrompt: () => "restart" } }));

    expect(result).toMatchObject({ ok: false, failure: "usage_limit" });
    expect(result.costUsdDelta).toBeCloseTo(0.06, 10);
  });
});

describe("BackendRouter: why the answering account changed (item 10)", () => {
  it("Given account 2 answered last and account 1 is free again in a new conversation, when account 1 answers, then the switch says it returned, from account 2", async () => {
    answered(account2, "claude-2");
    accounts(scenarios.success("from 1"));

    const result = await router(twoAccounts()).run(
      request({ mainConversation: { restartPrompt: () => "restart" } }),
    );

    expect(result.backendSwitch).toEqual({ fromId: "claude-2", reason: "returned", skipped: [] });
  });

  it("Given account 2 answered last and was removed from the queue, when account 1 answers, then the switch says it left the queue", async () => {
    answered(account2, "claude-2");
    accounts(scenarios.success("from 1"));

    const result = await router(undefined).run(
      request({ mainConversation: { restartPrompt: () => "restart" } }),
    );

    expect(result.backendSwitch).toEqual({ fromId: "claude-2", reason: "left_queue", skipped: [] });
  });
});

describe("BackendRouter: usage limit without a reset time (B)", () => {
  const limitWithoutReset = {
    steps: [
      ev.init(),
      ev.result({ is_error: true, result: "5-hour limit reached", api_error_status: 429, num_turns: 0 }),
      { exit: 1 },
    ] as FakeStep[],
  };

  it("Given account 1 at the limit without a reset time and account 2 without login, when a turn runs, then the failure is the usage limit (not the last failure), without a reset, handled by the queue, and account 1 waits a short recheck", async () => {
    accounts(limitWithoutReset, scenarios.authFailure());

    const result = await router(twoAccounts()).run(request());

    expect(result).toMatchObject({ ok: false, failure: "usage_limit", usageLimitQueued: true });
    expect(result.usageLimitResetsAt).toBeUndefined();
    expect(store.backends.get(HOME)).toMatchObject({
      blockReason: "usage_limit_no_reset",
      blockedUntil: clock.now() + USAGE_LIMIT_RECHECK_MS,
    });
  });

  it("Given the default one-account queue, when the limit comes without a reset time, then the failure passes through and is not marked as handled by the queue", async () => {
    fake.setScenario(limitWithoutReset);

    const result = await router(undefined).run(request());

    expect(result).toMatchObject({ ok: false, failure: "usage_limit" });
    expect(result.usageLimitQueued).toBeUndefined();
  });

  it("Given account 1 at the limit without a reset time a moment ago, when the next turn runs, then account 2 is tried first and account 1 stays as the last resort", async () => {
    block(HOME, "claude-1", clock.now() + USAGE_LIMIT_RECHECK_MS, "usage_limit_no_reset");
    accounts(scenarios.success("from 1"), scenarios.authFailure());

    const result = await router(twoAccounts()).run(request());

    expect(fake.spawns().map((spawn) => spawn.configDir)).toEqual([account2, null]);
    expect(result).toMatchObject({ ok: true, backendId: "claude-1" });
  });
});
