/**
 * Last-resort role of a 9router entry (Grok as the last queue member), end to end with the real router, the real
 * runner and the fake claude: when it may answer, when it must stay idle, what it never serves and which launch
 * profile it gets.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { failureNotice } from "../../../src/agent/auto-retry.js";
import { createClaudeCliRouter } from "../../../src/agent/backends/index.js";
import { BackendQueue } from "../../../src/agent/backends/queue.js";
import { GatewayRelay } from "../../../src/agent/providers/gateway-relay.js";
import { gatewayConfigDir } from "../../../src/agent/providers/ninerouter-provider.js";
import type { RunnerRequest } from "../../../src/agent/runner/claude-runner.js";
import {
  buildAssistantProfile,
  buildDelegatedProfile,
  buildGroupProfile,
} from "../../../src/agent/runner/launch-profile.js";
import { SqliteAgentStore } from "../../../src/agent/store/agent-store.js";
import {
  type BackendSpec,
  HOME_ACCOUNT_LABEL,
  isNineRouterBackend,
  parseAssistantConfig,
} from "../../../src/policy/assistant-config-schema.js";
import { FakeClaudeProcess, scenarios } from "../../helpers/fake-claude-runner.js";
import { FakeClock } from "../../helpers/fake-clock.js";

const SESSION = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const HOUR = 3_600_000;
const MINUTE = 60_000;
const LIMITS = { wallClockMs: 10_000, idleMs: 5_000, maxTurns: 3, maxBudgetUsd: null };

class MemKeys {
  constructor(public value: string | null = "fake-key") {}
  read(): string | null {
    return this.value;
  }
  exists(): boolean {
    return this.value !== null;
  }
  write(): void {}
  remove(): void {}
}

let fake: FakeClaudeProcess;
let store: SqliteAgentStore;
let clock: FakeClock;
let root: string;
let cwd: string;
let providersDir: string;
let account2: string;
let relay: GatewayRelay;

beforeEach(() => {
  fake = new FakeClaudeProcess();
  clock = new FakeClock();
  root = mkdtempSync(join(tmpdir(), "last-resort-"));
  cwd = join(root, "cwd");
  providersDir = join(root, "providers");
  account2 = join(root, "account-2");
  for (const dir of [cwd, providersDir, account2]) mkdirSync(dir);
  store = new SqliteAgentStore({ path: ":memory:", clock });
  relay = new GatewayRelay(() => clock.now());
});
afterEach(async () => {
  await relay.stop();
  store.close();
  fake.cleanup();
  rmSync(root, { recursive: true, force: true });
});

const CLAUDE_ACCOUNTS = () => [{ id: "claude-1" }, { id: "claude-2", configDir: account2 }];

function grokEntry(over: Record<string, unknown> = {}) {
  return { id: "grok", kind: "ninerouter", model: "bzl/grok-4.3", lastResort: true, ...over };
}

function queue(backends: unknown[]): BackendSpec[] {
  return parseAssistantConfig({ backends }).backends;
}

function router(specs: BackendSpec[], keys = new MemKeys()) {
  return createClaudeCliRouter({
    specs: () => specs,
    state: store.backends,
    clock,
    runner: { ...fake.runnerOptions(), clock, killGraceMs: 300, runtimeDir: cwd },
    nineRouterKeychain: keys,
    providersDir,
    relay,
  });
}

function grokDir(specs: BackendSpec[]): string {
  const grok = specs.find(isNineRouterBackend);
  if (!grok) throw new Error("no ninerouter entry");
  return gatewayConfigDir(providersDir, grok);
}

function request(over: Partial<RunnerRequest> = {}): RunnerRequest {
  return {
    runId: "run-1",
    prompt: "<owner_request>hi</owner_request>",
    sessionId: SESSION,
    resume: false,
    cwd,
    profile: buildAssistantProfile({
      home: "/home/me",
      stateDir: "/home/me/.wa-agent",
      workspaceDir: cwd,
      parentEnv: { PATH: process.env.PATH ?? "", HOME: "/home/me" },
      extraEnv: fake.env,
      model: "sonnet",
      fallbackModel: "haiku",
      allowedTools: ["mcp__wa__wa_chats_list"],
      appendSystemPrompt: "PERSONA",
    }),
    mcpConfig: { wa: { command: "/bin/wa-mcp", args: ["--profile", "assistant"], env: {} } },
    signal: new AbortController().signal,
    limits: LIMITS,
    ...over,
  };
}

/** The account (identity) is blocked by a usage limit that returns `ms` from now. */
function blockFor(account: string, backendId: string, ms: number): void {
  store.backends.recordBlock(
    { account, backendId },
    { reason: "usage_limit", until: clock.now() + ms, failure: "usage_limit" },
  );
}

function blockClaude(ms: number): void {
  blockFor(HOME_ACCOUNT_LABEL, "claude-1", ms);
  blockFor(account2, "claude-2", ms);
}

/** The launch argv without what legitimately differs per run: the model, its fallback and the temp mcp path. */
function comparableArgv(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "--model" || arg === "--fallback-model" || arg === "--mcp-config") {
      i++;
      continue;
    }
    out.push(arg);
  }
  return out;
}

describe("last-resort role: the flag off keeps today's behavior", () => {
  it("Given a 9router entry without the flag placed first, When a turn arrives, Then it answers first as before", async () => {
    const specs = queue([grokEntry({ lastResort: undefined, id: "grok" }), ...CLAUDE_ACCOUNTS()]);
    fake.setScenario(scenarios.success("from 9router"));

    const result = await router(specs).run(request());

    expect(specs[0]).toMatchObject({ kind: "ninerouter", lastResort: false });
    expect(result).toMatchObject({ ok: true, backendId: "grok" });
    expect(fake.spawns().map((s) => s.configDir)).toEqual([grokDir(specs)]);
  });

  it("Given a 9router entry without the flag after Claude and Claude at its limit for hours, When a turn arrives, Then it answers at once, with no wait", async () => {
    const specs = queue([...CLAUDE_ACCOUNTS(), grokEntry({ lastResort: false })]);
    blockClaude(5 * HOUR);
    fake.setScenario(scenarios.success("from 9router"));

    const result = await router(specs).run(request());

    expect(result).toMatchObject({ ok: true, backendId: "grok" });
  });
});

describe("last-resort role: when it answers", () => {
  it("Given both Claude accounts at the limit until hours from now, When a turn arrives, Then Grok answers in the same turn and the switch says why", async () => {
    const specs = queue([...CLAUDE_ACCOUNTS(), grokEntry()]);
    const resetsAt = Math.floor((clock.now() + 5 * HOUR) / 1000);
    fake.setScenario({
      steps: scenarios.usageLimit(resetsAt).steps,
      byConfigDir: {
        [account2]: scenarios.usageLimit(resetsAt).steps,
        [grokDir(specs)]: scenarios.success("answered by Grok").steps,
      },
    });

    const result = await router(specs).run(request({ mainConversation: { restartPrompt: () => "r" } }));

    expect(result).toMatchObject({ ok: true, backendId: "grok", text: "answered by Grok" });
    expect(result.backendSwitch?.reason).toBe("skipped");
    expect(result.backendSwitch?.skipped.map((s) => s.backendId)).toEqual(["claude-1", "claude-2"]);
    expect(fake.spawns().map((s) => s.configDir)).toEqual([null, account2, grokDir(specs)]);
  });

  it("Given Claude blocked for hours in the saved state, When a turn arrives, Then Grok answers without spawning Claude", async () => {
    const specs = queue([...CLAUDE_ACCOUNTS(), grokEntry()]);
    blockClaude(5 * HOUR);
    fake.setScenario(scenarios.success("answered by Grok"));

    const result = await router(specs).run(request());

    expect(result).toMatchObject({ ok: true, backendId: "grok" });
    expect(fake.spawns().map((s) => s.configDir)).toEqual([grokDir(specs)]);
  });

  it("Given every Claude account without a login, When a turn arrives, Then Grok answers", async () => {
    const specs = queue([
      { id: "claude-1" },
      { id: "claude-2", configDir: join(root, "missing") },
      grokEntry(),
    ]);
    fake.setScenario({
      steps: scenarios.authFailure().steps,
      byConfigDir: { [grokDir(specs)]: scenarios.success("answered by Grok").steps },
    });

    const result = await router(specs).run(request());

    expect(result).toMatchObject({ ok: true, backendId: "grok" });
    expect(store.backends.get(HOME_ACCOUNT_LABEL)?.blockReason).toBe("needs_login");
  });
});

describe("last-resort role: when it stays idle", () => {
  it("Given Claude at the limit but back in 5 minutes, When a turn arrives, Then Grok does not run and the failure is the usage limit with the reset", async () => {
    const specs = queue([...CLAUDE_ACCOUNTS(), grokEntry()]);
    blockClaude(5 * MINUTE);
    fake.setScenario(scenarios.success("never"));

    const result = await router(specs).run(request());

    expect(result).toMatchObject({
      ok: false,
      failure: "usage_limit",
      usageLimitResetsAt: Math.ceil((clock.now() + 5 * MINUTE) / 1000),
    });
    expect(fake.spawns()).toHaveLength(0);
  });

  it("Given one Claude account at the limit for hours and the other free, When a turn arrives, Then the free Claude answers and Grok is never spawned", async () => {
    const specs = queue([...CLAUDE_ACCOUNTS(), grokEntry()]);
    blockFor(HOME_ACCOUNT_LABEL, "claude-1", 5 * HOUR);
    fake.setScenario(scenarios.success("from Claude 2"));

    const result = await router(specs).run(request());

    expect(result).toMatchObject({ ok: true, backendId: "claude-2" });
    expect(fake.spawns().map((s) => s.configDir)).toEqual([account2]);
  });

  it("Given Grok listed first and a Claude account waiting for its recheck, When a turn arrives, Then that Claude account is tried before Grok", async () => {
    const specs = queue([grokEntry(), ...CLAUDE_ACCOUNTS()]);
    blockFor(HOME_ACCOUNT_LABEL, "claude-1", 5 * HOUR);
    store.backends.recordBlock(
      { account: account2, backendId: "claude-2" },
      { reason: "usage_limit_no_reset", until: clock.now() + 10 * MINUTE, failure: "usage_limit" },
    );
    fake.setScenario(scenarios.success("from Claude 2"));

    const result = await router(specs).run(request());

    expect(result).toMatchObject({ ok: true, backendId: "claude-2" });
    expect(fake.spawns().map((s) => s.configDir)).toEqual([account2]);
  });

  it("Given a dev session and the ~/.claude account at its limit, When it runs, Then Grok never serves it", async () => {
    const specs = queue([...CLAUDE_ACCOUNTS(), grokEntry({ classes: ["assistant-turn", "aux-no-tools"] })]);
    blockClaude(5 * HOUR);
    const profile = buildDelegatedProfile({
      home: "/home/me",
      stateDir: "/home/me/.wa-agent",
      parentEnv: { PATH: process.env.PATH ?? "" },
      extraEnv: fake.env,
      model: "sonnet",
      sessionCwd: cwd,
      mode: "readonly",
    });
    const { mcpConfig: _none, ...dev } = request({ profile });

    const result = await router(specs).run(dev);

    expect(result).toMatchObject({ ok: false, failure: "usage_limit" });
    expect(fake.spawns()).toHaveLength(0);
  });
});

describe("last-resort role: what it never serves", () => {
  it("Given Claude out and a turn with an image, When Grok does not declare images, Then it is skipped without a process", async () => {
    const specs = queue([...CLAUDE_ACCOUNTS(), grokEntry()]);
    blockClaude(5 * HOUR);
    fake.setScenario(scenarios.success("never"));

    const result = await router(specs).run(
      request({ images: [{ mediaType: "image/png", data: "iVBORw0KGgo=" }] }),
    );

    expect(result).toMatchObject({ ok: false, failure: "usage_limit" });
    expect(fake.spawns()).toHaveLength(0);
  });

  it("Given Claude out and a turn with an image, When Grok declares images, Then it answers through the same harness", async () => {
    const specs = queue([...CLAUDE_ACCOUNTS(), grokEntry({ capabilities: { images: true } })]);
    blockClaude(5 * HOUR);
    fake.setScenario(scenarios.success("saw it"));

    const result = await router(specs).run(
      request({ images: [{ mediaType: "image/png", data: "iVBORw0KGgo=" }] }),
    );

    expect(result).toMatchObject({ ok: true, backendId: "grok" });
    expect(fake.record().argv).toContain("--input-format");
  });

  it("Given Claude out and a group turn, When Grok does not declare Anthropic server tools, Then it is skipped without a process", async () => {
    const specs = queue([...CLAUDE_ACCOUNTS(), grokEntry()]);
    blockClaude(5 * HOUR);
    fake.setScenario(scenarios.success("never"));
    const group = request({
      profile: buildGroupProfile({
        home: "/home/me",
        stateDir: "/home/me/.wa-agent",
        parentEnv: { PATH: process.env.PATH ?? "", HOME: "/home/me" },
        extraEnv: fake.env,
        model: "sonnet",
        fallbackModel: "haiku",
        appendSystemPrompt: "GROUP PERSONA",
        accountDirs: [],
        browser: false,
        list: false,
      }),
    });

    const result = await router(specs).run(group);

    expect(result).toMatchObject({ ok: false, failure: "usage_limit" });
    expect(fake.spawns()).toHaveLength(0);
  });
});

describe("last-resort role: same permissions and tools as Claude", () => {
  it("Given the same turn answered once by Claude and once by Grok, When comparing the launch, Then argv (profile, permissions, tools, settings) is identical apart from the model", async () => {
    const specs = queue([...CLAUDE_ACCOUNTS(), grokEntry()]);
    fake.setScenario(scenarios.success("claude"));
    await router(specs).run(request());
    const onClaude = fake.record();
    blockClaude(5 * HOUR);
    fake.setScenario(scenarios.success("grok"));

    const result = await router(specs).run(request({ runId: "run-2" }));
    const onGrok = fake.record();

    expect(result).toMatchObject({ ok: true, backendId: "grok" });
    expect(onGrok.configDir).toBe(grokDir(specs));
    expect(comparableArgv(onGrok.argv)).toEqual(comparableArgv(onClaude.argv));
    expect(onGrok.argv).toContain("--permission-prompt-tool");
    expect(onGrok.argv).toContain("--strict-mcp-config");
    expect(onGrok.mcpConfig).toEqual(onClaude.mcpConfig);
    expect(onGrok.argv[onGrok.argv.indexOf("--model") + 1]).toBe("bzl/grok-4.3");
    expect(onGrok.envKeys).not.toContain("ANTHROPIC_API_KEY");
  });
});

describe("last-resort role: going back to Claude", () => {
  it("Given Grok answered the main conversation, When a Claude account is back on the next turn, Then Claude takes the conversation over with the restart prompt", async () => {
    const specs = queue([...CLAUDE_ACCOUNTS(), grokEntry()]);
    const main = { restartPrompt: () => "history + turn" };
    blockClaude(5 * HOUR);
    fake.setScenario(scenarios.success("from Grok"));
    const first = await router(specs).run(request({ mainConversation: main }));
    expect(first).toMatchObject({ ok: true, backendId: "grok" });

    clock.advance(5 * HOUR + MINUTE);
    store.backends.recordSuccess(
      { account: HOME_ACCOUNT_LABEL, backendId: "claude-1" },
      { startedAt: 0, answeredMain: false },
    );
    fake.setScenario(scenarios.success("from Claude again"));
    const second = await router(specs).run(request({ resume: true, mainConversation: main }));

    expect(second).toMatchObject({ ok: true, backendId: "claude-1", conversationRestarted: true });
    expect(second.backendSwitch).toMatchObject({ reason: "returned", fromId: "grok" });
    const last = fake.spawns().at(-1);
    expect(last).toMatchObject({ configDir: null, resume: false });
    expect(last?.stdin).toContain("history + turn");
  });

  it("Given Grok answered the main conversation and Claude is still out, When the next turn arrives, Then Grok resumes its own conversation", async () => {
    const specs = queue([...CLAUDE_ACCOUNTS(), grokEntry()]);
    const main = { restartPrompt: () => "history + turn" };
    blockClaude(5 * HOUR);
    fake.setScenario(scenarios.success("from Grok"));
    await router(specs).run(request({ mainConversation: main }));
    clock.advance(10 * MINUTE);

    const second = await router(specs).run(request({ resume: true, mainConversation: main }));

    expect(second).toMatchObject({ ok: true, backendId: "grok" });
    expect(second.conversationRestarted).toBeUndefined();
    expect(fake.spawns().at(-1)).toMatchObject({ configDir: grokDir(specs), resume: true });
  });
});

describe("last-resort role: key missing in the Keychain", () => {
  it("Given Claude out and no 9router key, When a turn arrives, Then Grok is skipped with a warning, nothing is spawned and the failure is the usage limit", async () => {
    const specs = queue([...CLAUDE_ACCOUNTS(), grokEntry()]);
    blockClaude(5 * HOUR);

    const result = await router(specs, new MemKeys(null)).run(request());

    expect(result).toMatchObject({
      ok: false,
      failure: "usage_limit",
      lastResortSkipped: {
        backendId: "grok",
        reason: "needs_login",
        provider: { name: "9router", loginHint: "run `wa 9router key set`" },
      },
    });
    expect(fake.spawns()).toHaveLength(0);
    const config = parseAssistantConfig({ backends: specs });
    const notice = failureNotice({
      result,
      config,
      autoRetry: "none",
      calls: [],
      usageLimit: () => "I hit the usage limit of the Claude plan.",
    });
    expect(notice).toBe(
      "I hit the usage limit of the Claude plan. The last-resort fallback grok (9router) could not answer either: it is not logged in: run `wa 9router key set`.",
    );
  });
});

describe("last-resort role: the limiter view of the queue", () => {
  const queueOf = (specs: BackendSpec[]) =>
    new BackendQueue({ specs: () => specs, state: store.backends, clock });

  it("Given Claude out for hours, When the limiter asks, Then the class is not blocked (Grok is open)", () => {
    const specs = queue([...CLAUDE_ACCOUNTS(), grokEntry()]);
    blockClaude(5 * HOUR);

    expect(queueOf(specs).classBlock("assistant-turn")).toBeNull();
  });

  it("Given Claude out for 5 minutes only, When the limiter asks, Then the class is blocked until then (Grok stays idle)", () => {
    const specs = queue([...CLAUDE_ACCOUNTS(), grokEntry()]);
    blockClaude(5 * MINUTE);

    expect(queueOf(specs).classBlock("assistant-turn")).toEqual({
      usageResetAt: clock.now() + 5 * MINUTE,
      retryAt: clock.now() + 5 * MINUTE,
    });
  });
});
