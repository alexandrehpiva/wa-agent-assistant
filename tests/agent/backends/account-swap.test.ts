/**
 * The account manager hot-swaps the `~/.claude` slot. A usage block belongs to the real account that hit it, not to the
 * folder, and the assistant takes the account manager's measurement into account instead of a usage algorithm of its
 * own. Incident reproduced here: the slot held account P (5-hour limit hit, block recorded on the slot folder), the
 * manager swapped it to account M, and M's own folder was wrongly blocked too, so every request was refused while M had
 * room. All files are fictitious, in a temporary folder.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  AccountAdvice,
  AccountAdvisor,
  AdvisedAccount,
} from "../../../src/agent/backends/account-advisor.js";
import { FileAccountIdentityProbe, hashAccountUuid } from "../../../src/agent/backends/account-registry.js";
import { BackendQueue, createClaudeCliRouter } from "../../../src/agent/backends/index.js";
import type { RunnerRequest } from "../../../src/agent/runner/claude-runner.js";
import { buildAssistantProfile } from "../../../src/agent/runner/launch-profile.js";
import { SqliteAgentStore } from "../../../src/agent/store/agent-store.js";
import {
  accountOf,
  HOME_ACCOUNT_LABEL,
  parseAssistantConfig,
} from "../../../src/policy/assistant-config-schema.js";
import { FakeClaudeProcess, scenarios } from "../../helpers/fake-claude-runner.js";
import { FakeClock } from "../../helpers/fake-clock.js";

const SESSION = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const LIMITS = { wallClockMs: 10_000, idleMs: 5_000, maxTurns: 7, maxBudgetUsd: null };
const WA_SERVER = { command: "/bin/wa-mcp", args: ["--profile", "assistant"], env: {} };
const HOUR_MS = 3_600_000;
const UUID_P = "11111111-1111-4111-8111-111111111111";
const UUID_M = "22222222-2222-4222-8222-222222222222";
const UUID_X = "33333333-3333-4333-8333-333333333333";
const HASH_P = hashAccountUuid(UUID_P);
const HASH_M = hashAccountUuid(UUID_M);

let root: string;
let home: string;
let folderM: string;
let folderX: string;
let cwd: string;
let runtimeDir: string;
let clock: FakeClock;
let store: SqliteAgentStore;
let fake: FakeClaudeProcess;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "account-swap-"));
  home = join(root, "home");
  folderM = join(root, "folder-m");
  folderX = join(root, "folder-x");
  cwd = join(root, "cwd");
  runtimeDir = join(root, "runtime");
  for (const dir of [home, folderM, folderX, cwd, runtimeDir]) mkdirSync(dir);
  clock = new FakeClock();
  store = new SqliteAgentStore({ path: ":memory:", clock });
  fake = new FakeClaudeProcess();
});
afterEach(() => {
  store.close();
  fake.cleanup();
  rmSync(root, { recursive: true, force: true });
});

function writeClaudeJson(dir: string, uuid: string): void {
  writeFileSync(
    join(dir, ".claude.json"),
    JSON.stringify({ oauthAccount: { accountUuid: uuid }, projects: {} }),
  );
}

/** claude-1 = the slot; claude-2 = a folder that holds account M; claude-3 = a folder with another account. */
const specsOf = () =>
  parseAssistantConfig({
    backends: [
      { id: "claude-1" },
      { id: "claude-2", configDir: folderM },
      { id: "claude-3", configDir: folderX },
    ],
  }).backends;
const specById = (id: string) => {
  const spec = specsOf().find((entry) => entry.id === id);
  if (!spec) throw new Error(`missing ${id}`);
  return spec;
};

/** Port fake of the account manager's advice: what `cca status --json` would have said. */
class FakeAdvisor implements AccountAdvisor {
  advice: AccountAdvice | null = null;
  refreshes = 0;
  read(): AccountAdvice | null {
    return this.advice;
  }
  async refresh(): Promise<void> {
    this.refreshes += 1;
  }
}

function advised(over: Partial<AdvisedAccount> & { id: string }): AdvisedAccount {
  return {
    configDir: null,
    measured: true,
    measuredAt: clock.now(),
    blocked: false,
    blockedUntil: null,
    headroomPercent: 80,
    ...over,
  };
}

function adviceOf(activeAccountId: string | null, accounts: AdvisedAccount[]): AccountAdvice {
  return { fetchedAt: clock.now(), activeAccountId, accounts };
}

const identityProbe = () => new FileAccountIdentityProbe({ home, clock });

function queueWith(advisor?: AccountAdvisor) {
  const list = specsOf();
  return new BackendQueue({
    specs: () => list,
    state: store.backends,
    clock,
    identity: identityProbe(),
    ...(advisor ? { advisor } : {}),
  });
}

function routerWith(advisor?: AccountAdvisor) {
  const list = specsOf();
  return createClaudeCliRouter({
    specs: () => list,
    state: store.backends,
    clock,
    runner: { ...fake.runnerOptions(), clock, runtimeDir, killGraceMs: 300 },
    identity: identityProbe(),
    ...(advisor ? { advisor } : {}),
  });
}

function request(over: Partial<RunnerRequest> = {}): RunnerRequest {
  return {
    runId: "run-1",
    prompt: "turn prompt",
    sessionId: SESSION,
    resume: false,
    cwd,
    profile: buildAssistantProfile({
      home: "/home/owner",
      stateDir: "/home/owner/.wa-agent",
      workspaceDir: cwd,
      parentEnv: { PATH: process.env.PATH ?? "", HOME: "/home/owner" },
      extraEnv: { ...fake.env },
      model: "sonnet",
      allowedTools: ["mcp__wa__wa_chats_list"],
    }),
    mcpConfig: { wa: WA_SERVER },
    signal: new AbortController().signal,
    limits: LIMITS,
    ...over,
  };
}

const spawnedDirs = () => fake.spawns().map((spawn) => spawn.configDir);

function usageBlock(id: string, until: number, identity: string | null): void {
  store.backends.recordBlock(
    { account: accountOf(specById(id)), backendId: id },
    { reason: "usage_limit", until, failure: "usage_limit", identity },
  );
}

/** Account P in the slot hit its 5-hour limit; later the manager swapped the slot to account M (M's folder exists too). */
function slotSwappedFromPToM(): number {
  writeClaudeJson(home, UUID_P);
  writeClaudeJson(folderM, UUID_M);
  writeClaudeJson(folderX, UUID_X);
  const until = clock.now() + 5 * HOUR_MS;
  usageBlock("claude-1", until, HASH_P);
  clock.advance(60_000);
  writeClaudeJson(home, UUID_M);
  return until;
}

describe("a usage block belongs to the account that hit it, not to the folder", () => {
  it("Given the slot account hit its limit, when the slot is still that account, then the slot is blocked until the reset", () => {
    writeClaudeJson(home, UUID_P);
    writeClaudeJson(folderM, UUID_M);
    const until = clock.now() + 5 * HOUR_MS;
    usageBlock("claude-1", until, HASH_P);

    const queue = queueWith();

    expect(queue.usageBlockedUntil(specById("claude-1"))).toBe(until);
  });

  it("Given the slot was swapped to account M after account P's block, when the queue is asked, then neither the slot nor M's own folder is blocked", () => {
    slotSwappedFromPToM();

    const queue = queueWith();

    expect(queue.usageBlockedUntil(specById("claude-1"))).toBeNull();
    expect(queue.usageBlockedUntil(specById("claude-2"))).toBeNull();
    expect(queue.classBlock("assistant-turn")).toBeNull();
  });

  it("Given the incident (slot swapped, P blocked), when a turn runs, then the slot answers with account M and the other folders stay untouched", async () => {
    slotSwappedFromPToM();
    fake.setScenario(scenarios.success("answer from M"));

    const result = await routerWith().run(request());

    expect(result).toMatchObject({ ok: true, text: "answer from M", backendId: "claude-1" });
    expect(spawnedDirs()).toEqual([null]);
  });

  it("Given a block row written before identities were recorded, when the same real account has another folder, then the block stays on its own folder and does not spread", () => {
    writeClaudeJson(home, UUID_M);
    writeClaudeJson(folderM, UUID_M);
    const until = clock.now() + HOUR_MS;
    usageBlock("claude-1", until, null);

    const queue = queueWith();

    expect(queue.usageBlockedUntil(specById("claude-1"))).toBe(until);
    expect(queue.usageBlockedUntil(specById("claude-2"))).toBeNull();
  });

  it("Given a block recorded with the account identity, when another folder holds the same account, then it is blocked until the same reset", () => {
    writeClaudeJson(home, UUID_M);
    writeClaudeJson(folderM, UUID_M);
    const until = clock.now() + HOUR_MS;
    usageBlock("claude-1", until, HASH_M);

    const queue = queueWith();

    expect(queue.usageBlockedUntil(specById("claude-2"))).toBe(until);
  });

  it("Given the slot account hits its limit in a turn, when the router records it, then the block carries the account identity and the next folder answers", async () => {
    writeClaudeJson(home, UUID_P);
    writeClaudeJson(folderM, UUID_M);
    fake.setScenario({
      steps: scenarios.usageLimit(Math.floor((clock.now() + 5 * HOUR_MS) / 1000)).steps,
      byConfigDir: { [folderM]: scenarios.success("from M folder").steps },
    });

    const result = await routerWith().run(request());

    expect(result).toMatchObject({ ok: true, text: "from M folder", backendId: "claude-2" });
    expect(store.backends.get(HOME_ACCOUNT_LABEL)?.blockIdentity).toBe(HASH_P);
  });

  it("Given a limit recorded for account P and a later swap, when every folder is at its limit, then the wait ends when the first account returns", () => {
    writeClaudeJson(home, UUID_P);
    writeClaudeJson(folderM, UUID_M);
    writeClaudeJson(folderX, UUID_X);
    const soon = clock.now() + HOUR_MS;
    usageBlock("claude-1", clock.now() + 5 * HOUR_MS, HASH_P);
    usageBlock("claude-2", soon, HASH_M);
    usageBlock("claude-3", clock.now() + 3 * HOUR_MS, hashAccountUuid(UUID_X));
    const queue = queueWith();

    expect(queue.classBlock("assistant-turn")).toMatchObject({ usageResetAt: soon, retryAt: soon });

    clock.advance(HOUR_MS + 1);

    expect(queue.classBlock("assistant-turn")).toBeNull();
  });
});

describe("a swap while a run is going", () => {
  it("Given the slot changes account during a run that hits the limit, when the router records it, then the block carries no identity and stays on that folder", async () => {
    writeClaudeJson(home, UUID_P);
    writeClaudeJson(folderM, UUID_M);
    // The slot holds account P until `claude` is launched, and account M after that.
    const swapping = {
      hashOf: (dir: string | null) => (dir === null && fake.spawns().length === 0 ? HASH_P : HASH_M),
    };
    const list = specsOf();
    const router = createClaudeCliRouter({
      specs: () => list,
      state: store.backends,
      clock,
      runner: { ...fake.runnerOptions(), clock, runtimeDir, killGraceMs: 300 },
      identity: swapping,
    });
    fake.setScenario({
      steps: scenarios.usageLimit(Math.floor((clock.now() + 5 * HOUR_MS) / 1000)).steps,
      byConfigDir: { [folderM]: scenarios.success("from M folder").steps },
    });

    const result = await router.run(request());

    expect(result).toMatchObject({ ok: true, backendId: "claude-2" });
    expect(store.backends.get(HOME_ACCOUNT_LABEL)?.blockIdentity).toBeNull();
  });
});

describe("the account manager's measurement", () => {
  it("Given the manager measures the slot account as blocked, when a turn runs, then it is skipped without launching claude and the next account answers", async () => {
    writeClaudeJson(home, UUID_M);
    writeClaudeJson(folderM, UUID_X);
    const advisor = new FakeAdvisor();
    advisor.advice = adviceOf("maitha", [
      advised({ id: "maitha", blocked: true, blockedUntil: clock.now() + 2 * HOUR_MS, headroomPercent: 0 }),
      advised({ id: "other", configDir: folderM }),
    ]);
    fake.setScenario(scenarios.success("from folder"));

    const result = await routerWith(advisor).run(request());

    expect(result).toMatchObject({ ok: true, text: "from folder", backendId: "claude-2" });
    expect(spawnedDirs()).toEqual([folderM]);
    expect(advisor.refreshes).toBeGreaterThan(0);
  });

  it("Given every account is blocked by the manager's measurement, when the class is checked, then the earliest return is the retry time", () => {
    writeClaudeJson(home, UUID_M);
    writeClaudeJson(folderM, UUID_X);
    writeClaudeJson(folderX, UUID_P);
    const advisor = new FakeAdvisor();
    const early = clock.now() + HOUR_MS;
    advisor.advice = adviceOf("maitha", [
      advised({ id: "maitha", blocked: true, blockedUntil: early + HOUR_MS }),
      advised({ id: "x", configDir: folderM, blocked: true, blockedUntil: early }),
      advised({ id: "p", configDir: folderX, blocked: true, blockedUntil: early + 2 * HOUR_MS }),
    ]);

    expect(queueWith(advisor).classBlock("assistant-turn")).toMatchObject({
      usageResetAt: early,
      retryAt: early,
    });
  });

  it("Given a block the assistant recorded, when the manager later measures the account as free, then the older block is stale and the account is tried again", () => {
    writeClaudeJson(home, UUID_M);
    usageBlock("claude-1", clock.now() + 4 * HOUR_MS, HASH_M);
    clock.advance(60_000);
    const advisor = new FakeAdvisor();
    advisor.advice = adviceOf("maitha", [advised({ id: "maitha" })]);

    expect(queueWith(advisor).usageBlockedUntil(specById("claude-1"))).toBeNull();
  });

  it("Given a block recorded after the manager's measurement, when the manager still says free, then the newer block stands", () => {
    writeClaudeJson(home, UUID_M);
    const advisor = new FakeAdvisor();
    advisor.advice = adviceOf("maitha", [advised({ id: "maitha", measuredAt: clock.now() - 60_000 })]);
    const until = clock.now() + HOUR_MS;
    usageBlock("claude-1", until, HASH_M);

    expect(queueWith(advisor).usageBlockedUntil(specById("claude-1"))).toBe(until);
  });

  it("Given the manager has no advice (not installed or too old), when the queue is asked, then only the recorded blocks count", () => {
    writeClaudeJson(home, UUID_M);
    const until = clock.now() + HOUR_MS;
    usageBlock("claude-1", until, HASH_M);
    const advisor = new FakeAdvisor();

    expect(queueWith(advisor).usageBlockedUntil(specById("claude-1"))).toBe(until);
    expect(queueWith(advisor).usageBlockedUntil(specById("claude-2"))).toBeNull();
  });

  it("Given an unmeasured account the manager reports as blocked, when the queue is asked, then it is not treated as blocked", () => {
    writeClaudeJson(home, UUID_M);
    const advisor = new FakeAdvisor();
    advisor.advice = adviceOf("maitha", [
      advised({ id: "maitha", measured: false, blocked: true, blockedUntil: clock.now() + HOUR_MS }),
    ]);

    expect(queueWith(advisor).usageBlockedUntil(specById("claude-1"))).toBeNull();
  });
});
