/**
 * The account queue reads (read-only) the Claude account registry: duplicate accounts count as one, and an account
 * reserved by another holder goes to the end of the queue. All files are fictitious, in a temporary folder.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ASSISTANT_RESERVATION_HOLDER,
  FileAccountIdentityProbe,
  FileAccountRegistryReader,
  hashAccountUuid,
} from "../../../src/agent/backends/account-registry.js";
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
const RESETS_AT_SEC = 1_800_003_600;
const HOUR_MS = 3_600_000;
/** Fictitious values planted in the files; they must never appear in logs. */
const UUID_A = "11111111-1111-4111-8111-111111111111";
const UUID_B = "22222222-2222-4222-8222-222222222222";
const PLANTED_EMAIL = "pessoa.ficticia@example.invalid";
const HASH_A = hashAccountUuid(UUID_A);
const HASH_B = hashAccountUuid(UUID_B);

interface LogCall {
  fields: Record<string, unknown>;
  message: string;
}

let root: string;
let home: string;
let dupDir: string;
let otherDir: string;
let ccaDir: string;
let cwd: string;
let runtimeDir: string;
let clock: FakeClock;
let store: SqliteAgentStore;
let fake: FakeClaudeProcess;
let logs: LogCall[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "account-registry-"));
  home = join(root, "home");
  dupDir = join(root, "dup");
  otherDir = join(root, "other");
  ccaDir = join(root, "cca");
  cwd = join(root, "cwd");
  runtimeDir = join(root, "runtime");
  for (const dir of [home, dupDir, otherDir, ccaDir, cwd, runtimeDir]) mkdirSync(dir);
  clock = new FakeClock();
  store = new SqliteAgentStore({ path: ":memory:", clock });
  fake = new FakeClaudeProcess();
  logs = [];
});
afterEach(() => {
  store.close();
  fake.cleanup();
  rmSync(root, { recursive: true, force: true });
});

const logger = { warn: (fields: Record<string, unknown>, message: string) => logs.push({ fields, message }) };

function writeClaudeJson(dir: string, uuid: string): void {
  writeFileSync(
    join(dir, ".claude.json"),
    JSON.stringify({ oauthAccount: { accountUuid: uuid, emailAddress: PLANTED_EMAIL }, projects: {} }),
  );
}

function registryAccount(id: string, configDir: string | null, accountHash: string | null) {
  return {
    id,
    label: id,
    configDir,
    accountHash,
    orgName: null,
    orgType: null,
    plan: null,
    emailMasked: null,
    hasExtraUsage: null,
    class: "work",
    vaulted: false,
  };
}

function writeRegistry(accounts: unknown[], duplicateGroups?: unknown[]): void {
  writeFileSync(
    join(ccaDir, "accounts.json"),
    JSON.stringify({ version: 1, accounts, ...(duplicateGroups ? { duplicateGroups } : {}) }),
  );
}

function writeReservations(reservations: { accountId: string; holder: string; expiresAt: number }[]): void {
  writeFileSync(
    join(ccaDir, "reservations.json"),
    JSON.stringify({
      version: 1,
      reservations: reservations.map((entry) => ({
        accountId: entry.accountId,
        holder: entry.holder,
        reason: `user session ${PLANTED_EMAIL}`,
        expiresAt: new Date(entry.expiresAt).toISOString(),
      })),
    }),
  );
}

const registryReader = () =>
  new FileAccountRegistryReader({
    registryFile: join(ccaDir, "accounts.json"),
    reservationsFile: join(ccaDir, "reservations.json"),
    clock,
    logger,
  });
const identityProbe = () => new FileAccountIdentityProbe({ home, clock, logger });

/** Queue in a typical configuration order: claude-1 (default), claude-3 (same account as 1), claude-2 (another account). */
const QUEUE = () => [
  { id: "claude-1" },
  { id: "claude-3", configDir: dupDir },
  { id: "claude-2", configDir: otherDir },
];
const specsOf = () => parseAssistantConfig({ backends: QUEUE() }).backends;
const specById = (id: string) => {
  const spec = specsOf().find((entry) => entry.id === id);
  if (!spec) throw new Error(`missing ${id}`);
  return spec;
};

function queueWith(options: { registry?: boolean; identity?: boolean }) {
  const specs = specsOf();
  return new BackendQueue({
    specs: () => specs,
    state: store.backends,
    clock,
    ...(options.registry ? { registry: registryReader() } : {}),
    ...(options.identity ? { identity: identityProbe() } : {}),
  });
}

function routerWith(options: { registry?: boolean; identity?: boolean }) {
  const specs = specsOf();
  return createClaudeCliRouter({
    specs: () => specs,
    state: store.backends,
    clock,
    runner: { ...fake.runnerOptions(), clock, runtimeDir, killGraceMs: 300 },
    ...(options.registry ? { registry: registryReader() } : {}),
    ...(options.identity ? { identity: identityProbe() } : {}),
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

/** Which folders the fake `claude` was launched with, in order (`null` = `~/.claude`). */
const spawnedDirs = () => fake.spawns().map((spawn) => spawn.configDir);

/** `identity`: the real account behind the folder when the router recorded the block (`null` = an older row). */
function usageBlock(id: string, until: number, identity: string | null = null): void {
  const spec = specById(id);
  store.backends.recordBlock(
    { account: accountOf(spec), backendId: id },
    { reason: "usage_limit", until, failure: "usage_limit", identity },
  );
}

describe("missing registry: nothing changes", () => {
  it("Given no registry files and no .claude.json, when the queue is asked, then every account is its own group and none is reserved", () => {
    const queue = queueWith({ registry: true, identity: true });

    expect(queue.groupOf(specById("claude-1"))).toEqual([specById("claude-1")]);
    expect(queue.distinctAccounts(specsOf())).toBe(3);
    expect(specsOf().some((spec) => queue.reservedByOther(spec))).toBe(false);
    expect(logs).toEqual([]);
  });

  it("Given no registry, when account 1 hits the usage limit, then the next account in the configured order answers (today's behavior)", async () => {
    fake.setScenario({
      steps: scenarios.usageLimit(RESETS_AT_SEC).steps,
      byConfigDir: {
        [dupDir]: scenarios.success("from dup").steps,
        [otherDir]: scenarios.success("other").steps,
      },
    });

    const result = await routerWith({ registry: true, identity: true }).run(request());

    expect(result).toMatchObject({ ok: true, text: "from dup", backendId: "claude-3" });
    expect(spawnedDirs()).toEqual([null, dupDir]);
  });
});

describe("duplicate accounts count as one", () => {
  it("Given two folders with the same account in their .claude.json, when one hits the usage limit, then the other is blocked until the same reset and nothing leaves the queue", () => {
    writeClaudeJson(home, UUID_A);
    writeClaudeJson(dupDir, UUID_A);
    writeClaudeJson(otherDir, UUID_B);
    const queue = queueWith({ identity: true });
    const reset = clock.now() + HOUR_MS;

    usageBlock("claude-1", reset, HASH_A);

    expect(queue.usageBlockedUntil(specById("claude-3"))).toBe(reset);
    expect(queue.usageBlockedUntil(specById("claude-2"))).toBeNull();
    expect(queue.groupOf(specById("claude-1")).map((spec) => spec.id)).toEqual(["claude-1", "claude-3"]);
    expect(queue.distinctAccounts(specsOf())).toBe(2);
    expect(queue.eligible("assistant-turn").map((spec) => spec.id)).toEqual([
      "claude-1",
      "claude-3",
      "claude-2",
    ]);
    expect(queue.classBlock("assistant-turn")).toBeNull();
  });

  it("Given the duplicate pair and the limit hit on account 1, when a turn runs, then the other account answers and the duplicate is never started", async () => {
    writeClaudeJson(home, UUID_A);
    writeClaudeJson(dupDir, UUID_A);
    writeClaudeJson(otherDir, UUID_B);
    fake.setScenario({
      steps: scenarios.usageLimit(RESETS_AT_SEC).steps,
      byConfigDir: {
        [dupDir]: scenarios.success("dup").steps,
        [otherDir]: scenarios.success("from other").steps,
      },
    });

    const result = await routerWith({ identity: true }).run(
      request({ mainConversation: { restartPrompt: () => "restart" } }),
    );

    expect(result).toMatchObject({ ok: true, text: "from other", backendId: "claude-2" });
    expect(spawnedDirs()).toEqual([null, otherDir]);
    expect(result.backendSwitch?.skipped.map((skip) => skip.backendId)).toEqual(["claude-1", "claude-3"]);
  });

  it("Given the same account known only by the registry hash, when one folder is blocked, then the other is blocked too", () => {
    writeRegistry([
      registryAccount("default", null, HASH_A),
      registryAccount("second", dupDir, HASH_A),
      registryAccount("third", otherDir, HASH_B),
    ]);
    const queue = queueWith({ registry: true });
    const reset = clock.now() + HOUR_MS;

    usageBlock("claude-3", reset, HASH_A);

    expect(queue.usageBlockedUntil(specById("claude-1"))).toBe(reset);
    expect(queue.usageBlockedUntil(specById("claude-2"))).toBeNull();
  });

  it("Given the default slot is hot-swapped to another account, when the identity cache expires, then the group follows the new account", () => {
    writeClaudeJson(home, UUID_A);
    writeClaudeJson(dupDir, UUID_A);
    const queue = queueWith({ identity: true });
    expect(queue.groupOf(specById("claude-1"))).toHaveLength(2);

    writeClaudeJson(home, UUID_B);
    clock.advance(60_000);

    expect(queue.groupOf(specById("claude-1"))).toHaveLength(1);
  });

  it("Given a login failure on one folder, when the duplicate is asked, then login is not shared (each folder has its own credentials)", () => {
    writeClaudeJson(home, UUID_A);
    writeClaudeJson(dupDir, UUID_A);
    const queue = queueWith({ identity: true });
    store.backends.recordBlock(
      { account: HOME_ACCOUNT_LABEL, backendId: "claude-1" },
      { reason: "needs_login", until: clock.now() + HOUR_MS, failure: "not_logged_in" },
    );

    expect(queue.needsLoginUntil(specById("claude-1"))).not.toBeNull();
    expect(queue.needsLoginUntil(specById("claude-3"))).toBeNull();
  });

  it("Given only duplicates of one real account, when one hits the limit, then the limit still queues nothing extra (a single real account)", () => {
    writeClaudeJson(home, UUID_A);
    writeClaudeJson(dupDir, UUID_A);
    writeClaudeJson(otherDir, UUID_A);
    const queue = queueWith({ identity: true });

    expect(queue.distinctAccounts(specsOf())).toBe(1);
  });
});

describe("reservations push to the end of the queue", () => {
  beforeEach(() => {
    writeClaudeJson(home, UUID_A);
    writeClaudeJson(dupDir, UUID_A);
    writeClaudeJson(otherDir, UUID_B);
    writeRegistry([
      registryAccount("default", null, HASH_A),
      registryAccount("second", dupDir, HASH_A),
      registryAccount("third", otherDir, HASH_B),
    ]);
    fake.setScenario({
      steps: scenarios.success("from 1").steps,
      byConfigDir: {
        [dupDir]: scenarios.success("from dup").steps,
        [otherDir]: scenarios.success("from other").steps,
      },
    });
  });

  it("Given an active user-session reservation on the account of claude-1, when a background turn runs, then the free account answers first and the reservation covers its duplicate", async () => {
    writeReservations([{ accountId: "default", holder: "user-session", expiresAt: clock.now() + HOUR_MS }]);

    const result = await routerWith({ registry: true, identity: true }).run(request());

    expect(result).toMatchObject({ ok: true, text: "from other", backendId: "claude-2" });
    expect(spawnedDirs()).toEqual([otherDir]);
  });

  it("Given the reservation expires, when the next turn runs, then claude-1 is first again", async () => {
    writeReservations([{ accountId: "default", holder: "user-session", expiresAt: clock.now() + HOUR_MS }]);
    const router = routerWith({ registry: true, identity: true });
    await router.run(request());
    expect(spawnedDirs()).toEqual([otherDir]);

    clock.advance(HOUR_MS + 1000);
    const result = await router.run(request({ runId: "run-2" }));

    expect(result).toMatchObject({ ok: true, text: "from 1", backendId: "claude-1" });
  });

  it("Given the free account is at the limit, when a background turn runs, then the reserved account still answers (never removed from the queue)", async () => {
    writeReservations([{ accountId: "default", holder: "user-session", expiresAt: clock.now() + HOUR_MS }]);
    usageBlock("claude-2", clock.now() + HOUR_MS);

    const result = await routerWith({ registry: true, identity: true }).run(request());

    expect(result).toMatchObject({ ok: true, text: "from 1", backendId: "claude-1" });
  });

  it("Given an interactive request, when the account is reserved by the user, then the reservation is ignored", async () => {
    writeReservations([{ accountId: "default", holder: "user-session", expiresAt: clock.now() + HOUR_MS }]);

    const result = await routerWith({ registry: true, identity: true }).run(
      request({ urgency: "interactive" }),
    );

    expect(result).toMatchObject({ ok: true, text: "from 1", backendId: "claude-1" });
  });

  it("Given a reservation held by the assistant itself, when a turn runs, then the order does not change", async () => {
    writeReservations([
      { accountId: "default", holder: ASSISTANT_RESERVATION_HOLDER, expiresAt: clock.now() + HOUR_MS },
    ]);

    const result = await routerWith({ registry: true, identity: true }).run(request());

    expect(result).toMatchObject({ backendId: "claude-1" });
  });

  it("Given a turn that already ran a tool on the reserved account, when the turn continues, then it keeps that account (tool lock)", async () => {
    writeReservations([{ accountId: "default", holder: "user-session", expiresAt: clock.now() + HOUR_MS }]);
    const turn = { account: HOME_ACCOUNT_LABEL, ranTools: true };

    const result = await routerWith({ registry: true, identity: true }).run(request({ turn }));

    expect(result).toMatchObject({ ok: true, text: "from 1", backendId: "claude-1" });
  });

  it("Given a conversation owned by the reserved account, when it resumes, then the owner goes first (no restart)", async () => {
    store.backends.bindSession(SESSION, HOME_ACCOUNT_LABEL);
    writeReservations([{ accountId: "default", holder: "user-session", expiresAt: clock.now() + HOUR_MS }]);

    const result = await routerWith({ registry: true, identity: true }).run(request({ resume: true }));

    expect(result).toMatchObject({ backendId: "claude-1" });
    expect(result.conversationRestarted).toBeUndefined();
  });
});

describe("corrupt or invalid files are tolerated", () => {
  it("Given a corrupted accounts.json, when the queue is asked, then it behaves as without a registry and warns once without personal data", () => {
    writeFileSync(join(ccaDir, "accounts.json"), `{ "version": 1, "email": "${PLANTED_EMAIL}", `);
    const queue = queueWith({ registry: true });

    expect(queue.groupOf(specById("claude-1"))).toHaveLength(1);
    expect(queue.reservedByOther(specById("claude-1"))).toBe(false);
    clock.advance(60_000);
    expect(queue.reservedByOther(specById("claude-1"))).toBe(false);
    expect(logs).toHaveLength(1);
  });

  it("Given a valid accounts.json with a wrong shape, when the queue is asked, then nothing throws and nothing changes", () => {
    writeFileSync(join(ccaDir, "accounts.json"), JSON.stringify({ version: 2, accounts: "x" }));
    const queue = queueWith({ registry: true });

    expect(() => queue.classBlock("assistant-turn")).not.toThrow();
    expect(queue.distinctAccounts(specsOf())).toBe(3);
  });

  it("Given a corrupted reservations.json, when the queue is asked, then duplicates still work and reservations are ignored", () => {
    writeRegistry([registryAccount("default", null, HASH_A), registryAccount("second", dupDir, HASH_A)]);
    writeFileSync(join(ccaDir, "reservations.json"), "not json at all");
    const queue = queueWith({ registry: true });

    expect(queue.groupOf(specById("claude-1")).map((spec) => spec.id)).toEqual(["claude-1", "claude-3"]);
    expect(queue.reservedByOther(specById("claude-1"))).toBe(false);
  });

  it("Given a .claude.json that is not JSON or has no oauthAccount, when the identity is read, then the account is unknown and nothing throws", () => {
    writeFileSync(join(home, ".claude.json"), "{ broken");
    writeFileSync(join(dupDir, ".claude.json"), JSON.stringify({ projects: {} }));
    const probe = identityProbe();

    expect(probe.hashOf(null)).toBeNull();
    expect(probe.hashOf(dupDir)).toBeNull();
    expect(probe.hashOf(otherDir)).toBeNull();
  });

  it("Given a registry that changes to a valid file after being corrupted, when the cache expires, then the new content is used", () => {
    writeFileSync(join(ccaDir, "accounts.json"), "{");
    const queue = queueWith({ registry: true });
    expect(queue.groupOf(specById("claude-1"))).toHaveLength(1);

    writeRegistry([registryAccount("default", null, HASH_A), registryAccount("second", dupDir, HASH_A)]);
    clock.advance(60_000);

    expect(queue.groupOf(specById("claude-1"))).toHaveLength(2);
  });
});

describe("no personal data in logs", () => {
  it("Given corrupted files that contain planted email, uuid and paths, when everything is read, then the log carries only fixed messages", () => {
    writeFileSync(
      join(ccaDir, "accounts.json"),
      `{"version":1,"accounts":[{"emailAddress":"${PLANTED_EMAIL}"}]}`,
    );
    writeFileSync(join(home, ".claude.json"), `{"oauthAccount": {"accountUuid": "${UUID_A}"`);
    const queue = queueWith({ registry: true, identity: true });

    queue.groupOf(specById("claude-1"));
    queue.reservedByOther(specById("claude-2"));

    const text = JSON.stringify(logs);
    expect(logs.length).toBeGreaterThan(0);
    for (const secret of [PLANTED_EMAIL, UUID_A, HASH_A, root, home, ccaDir, dupDir]) {
      expect(text).not.toContain(secret);
    }
    for (const call of logs) expect(call.fields).toEqual({});
  });

  it("Given valid files, when the identity and registry are read, then nothing is logged and the code stores only the 6-hex hash", () => {
    writeClaudeJson(home, UUID_A);
    writeRegistry([registryAccount("default", null, HASH_A)]);
    const probe = identityProbe();

    expect(probe.hashOf(null)).toBe(HASH_A);
    expect(HASH_A).toMatch(/^[0-9a-f]{6}$/);
    expect(registryReader().read()?.accounts[0]).toEqual({
      id: "default",
      configDir: null,
      accountHash: HASH_A,
    });
    expect(logs).toEqual([]);
  });
});
