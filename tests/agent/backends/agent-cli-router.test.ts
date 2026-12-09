import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createClaudeCliRouter } from "../../../src/agent/backends/index.js";
import type { RunnerRequest } from "../../../src/agent/runner/claude-runner.js";
import { buildAssistantProfile, buildDelegatedProfile } from "../../../src/agent/runner/launch-profile.js";
import { SqliteAgentStore } from "../../../src/agent/store/agent-store.js";
import type { BackendSpec } from "../../../src/policy/assistant-config-schema.js";
import { HOME_BACKEND_ID } from "../../../src/policy/assistant-config-schema.js";
import { FAKE_AGENT_PATH, FakeAgentProcess } from "../../helpers/fake-agent-runner.js";
import { ev, FakeClaudeProcess, scenarios } from "../../helpers/fake-claude-runner.js";
import { FakeClock } from "../../helpers/fake-clock.js";

const SESSION = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const WA_SERVER = { command: "/bin/wa-mcp", args: ["--profile", "assistant"], env: {} };
const LIMITS = { wallClockMs: 30_000, idleMs: 5_000, maxTurns: 3, maxBudgetUsd: null as number | null };

let claudeFake: FakeClaudeProcess;
let agentFake: FakeAgentProcess;
let agentWs: string;
let store: SqliteAgentStore;
let clock: FakeClock;

beforeEach(() => {
  claudeFake = new FakeClaudeProcess();
  agentFake = new FakeAgentProcess();
  agentWs = mkdtempSync(join(tmpdir(), "agent-queue-ws-"));
  clock = new FakeClock();
  store = new SqliteAgentStore({ path: ":memory:", clock });
});
afterEach(() => {
  store.close();
  claudeFake.cleanup();
  agentFake.cleanup();
  rmSync(agentWs, { recursive: true, force: true });
});

function backends(): BackendSpec[] {
  return [
    { id: HOME_BACKEND_ID, kind: "claude-cli", configDir: null, classes: ["assistant-turn", "aux-no-tools"] },
    {
      id: "cursor-agent",
      kind: "agent-cli",
      workDir: agentWs,
      command: null,
      model: null,
      classes: ["assistant-turn", "aux-no-tools"],
    },
  ];
}

function backendsCursorFirst(): BackendSpec[] {
  return [
    {
      id: "cursor-agent",
      kind: "agent-cli",
      workDir: agentWs,
      command: null,
      model: null,
      classes: ["aux-no-tools"],
    },
    {
      id: HOME_BACKEND_ID,
      kind: "claude-cli",
      configDir: null,
      classes: ["assistant-turn", "aux-no-tools"],
    },
  ];
}

function makeRouter(specs: () => BackendSpec[] = backends) {
  return createClaudeCliRouter({
    specs,
    state: store.backends,
    clock,
    runner: { ...claudeFake.runnerOptions(), clock, killGraceMs: 300 },
    agentCommand: process.execPath,
    agent: { commandPrefixArgs: [FAKE_AGENT_PATH] },
  });
}

function assistantReq(over: Partial<RunnerRequest> = {}): RunnerRequest {
  const profile = buildAssistantProfile({
    home: "/home/owner",
    stateDir: "/home/owner/.wa-agent",
    workspaceDir: agentWs,
    parentEnv: { PATH: process.env.PATH ?? "", HOME: "/home/owner" },
    extraEnv: { ...claudeFake.env, ...agentFake.runnerOptions(agentWs).env } as Record<string, string>,
    model: "sonnet",
    allowedTools: ["mcp__wa__wa_chats_list"],
  });
  return {
    runId: "run-1",
    prompt: "turn",
    sessionId: SESSION,
    resume: false,
    cwd: agentWs,
    profile,
    mcpConfig: { wa: WA_SERVER },
    signal: new AbortController().signal,
    limits: LIMITS,
    ...over,
  };
}

describe("BackendRouter with agent-cli", () => {
  it("Given claude-cli blocked by usage limit and agent-cli healthy, when an aux-no-tools run arrives, then agent-cli answers", async () => {
    claudeFake.setScenario({
      steps: [
        ev.rateLimit("exceeded", clock.now() / 1000 + 3600),
        ev.result({ is_error: true, subtype: "error", result: "" }),
      ],
    });
    agentFake.setScenario({
      steps: [ev.init({ apiKeySource: "login" }), ev.text("via cursor"), ev.result({ result: "via cursor" })],
    });
    const result = await makeRouter().run(assistantReq({ taskClass: "aux-no-tools", mcpConfig: undefined }));
    expect(result.ok).toBe(true);
    expect(result.backendId).toBe("cursor-agent");
    expect(result.text).toContain("via cursor");
  });

  it("Given claude blocked by usage limit and cursor-agent serves assistant-turn, when an assistant-turn arrives, then cursor-agent answers in the same turn", async () => {
    claudeFake.setScenario(scenarios.usageLimit());
    agentFake.setScenario({
      steps: [
        ev.init({ apiKeySource: "login" }),
        ev.text("via cursor no zap"),
        ev.result({ result: "via cursor no zap" }),
      ],
    });
    const result = await makeRouter().run(assistantReq());
    expect(result.ok).toBe(true);
    expect(result.backendId).toBe("cursor-agent");
    expect(result.text).toContain("via cursor no zap");
    expect(claudeFake.spawns().length).toBeGreaterThanOrEqual(1);
    expect(agentFake.spawnCount()).toBe(1);
  });

  it("Given a dev-session request, when the queue has agent-cli, then only the ~/.claude runner is spawned", async () => {
    claudeFake.setScenario(scenarios.success("dev ok"));
    agentFake.setScenario({ steps: [ev.result({ result: "nope" })] });
    const profile = buildDelegatedProfile({
      home: "/home/owner",
      stateDir: "/home/owner/.wa-agent",
      sessionCwd: agentWs,
      parentEnv: { PATH: process.env.PATH ?? "", HOME: "/home/owner", ...claudeFake.env },
      extraEnv: claudeFake.env,
      model: "sonnet",
      mode: "readonly",
    });
    await makeRouter().run({
      ...assistantReq({ profile, mcpConfig: undefined }),
      taskClass: "dev-session",
    });
    expect(claudeFake.spawns().length).toBe(1);
    expect(agentFake.spawnCount()).toBe(0);
  });

  it("Given the agent-cli first and not logged in, when aux-no-tools runs, then it fails over to claude and skips the agent-cli on the next run", async () => {
    agentFake.setScenario({ steps: [{ stderr: "Not logged in\n" }, { exit: 1 }] });
    claudeFake.setScenario(scenarios.success("from claude"));
    const router = makeRouter(() => backendsCursorFirst());
    const first = await router.run(assistantReq({ taskClass: "aux-no-tools", mcpConfig: undefined }));
    expect(first.ok).toBe(true);
    expect(first.backendId).toBe(HOME_BACKEND_ID);
    expect(agentFake.spawnCount()).toBe(1);
    const second = await router.run(assistantReq({ taskClass: "aux-no-tools", mcpConfig: undefined }));
    expect(second.ok).toBe(true);
    expect(second.backendId).toBe(HOME_BACKEND_ID);
    expect(agentFake.spawnCount()).toBe(1);
  });
});
