import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBackendRouter } from "../../../src/agent/backends/index.js";
import type { RunnerRequest } from "../../../src/agent/runner/claude-runner.js";
import { buildAssistantProfile } from "../../../src/agent/runner/launch-profile.js";
import { SqliteAgentStore } from "../../../src/agent/store/agent-store.js";
import { HOME_ACCOUNT_LABEL, parseAssistantConfig } from "../../../src/policy/assistant-config-schema.js";
import { FakeClaudeProcess, scenarios } from "../../helpers/fake-claude-runner.js";
import { FakeClock } from "../../helpers/fake-clock.js";

class MemKeychain {
  private value: string | null = "nr-key";
  read(): string | null {
    return this.value;
  }
  write(key: string): void {
    this.value = key;
  }
  exists(): boolean {
    return this.value !== null;
  }
  remove(): void {
    this.value = null;
  }
}

const LIMITS = { wallClockMs: 10_000, idleMs: 5_000, maxTurns: 5, maxBudgetUsd: null };

describe("backend queue with openai-http", () => {
  let fake: FakeClaudeProcess;
  let root: string;
  let cwd: string;
  let runtimeDir: string;
  let clock: FakeClock;
  let store: SqliteAgentStore;
  let httpBase: string;
  let httpStatus = 503;
  let server: ReturnType<typeof createServer>;

  beforeEach(async () => {
    fake = new FakeClaudeProcess();
    root = mkdtempSync(join(tmpdir(), "openai-router-"));
    cwd = join(root, "cwd");
    runtimeDir = join(root, "runtime");
    mkdirSync(cwd);
    mkdirSync(runtimeDir);
    clock = new FakeClock();
    store = new SqliteAgentStore({ path: ":memory:", clock });
    server = createServer((_req, res) => {
      res.writeHead(httpStatus, { "Content-Type": "application/json" });
      res.end('{"choices":[{"message":{"content":"nope"}}]}');
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    httpBase = `http://127.0.0.1:${port}/v1`;
    httpStatus = 503;
  });

  afterEach(() => {
    store.close();
    fake.cleanup();
    rmSync(root, { recursive: true, force: true });
    server.close();
  });

  function request(): RunnerRequest {
    return {
      runId: "run-aux",
      prompt: "fix the transcription",
      sessionId: "sess-aux",
      resume: false,
      cwd,
      profile: buildAssistantProfile({
        home: "/home/owner",
        stateDir: "/home/owner/.wa-agent",
        workspaceDir: cwd,
        parentEnv: { PATH: process.env.PATH ?? "", HOME: "/home/owner" },
        extraEnv: fake.env,
        model: "sonnet",
        allowedTools: [],
      }),
      signal: new AbortController().signal,
      limits: LIMITS,
      taskClass: "aux-no-tools",
    };
  }

  function blockClaudeHome(until: number): void {
    store.backends.recordBlock(
      { account: HOME_ACCOUNT_LABEL, backendId: "claude-1" },
      { reason: "usage_limit", until, failure: "usage_limit" },
    );
  }

  it("Given claude-1 blocked by usage limit and 9router returning 503, When an aux-no-tools run runs, Then only 9router runs and the aggregated failure is usage_limit", async () => {
    blockClaudeHome(clock.now() + 3_600_000);
    const backends = parseAssistantConfig({
      backends: [
        { id: "claude-1" },
        {
          id: "9router",
          kind: "openai-http",
          baseUrl: httpBase,
          model: "nim-combo",
          classes: ["aux-no-tools"],
        },
      ],
    }).backends;
    const router = createBackendRouter({
      specs: () => backends,
      state: store.backends,
      clock,
      nineRouterKeychain: new MemKeychain(),
      claude: { ...fake.runnerOptions(), clock, runtimeDir, killGraceMs: 300 },
      agentCommand: null,
    });
    const result = await router.run(request());
    expect(result.ok).toBe(false);
    expect(result.backendId).toBe("9router");
    // With claude-1 blocked by its limit, the aggregated failure prioritizes usage_limit.
    expect(result.failure).toBe("usage_limit");
    expect(fake.spawns()).toHaveLength(0);
  });

  it("Given claude-1 blocked and 9router healthy, When an aux-no-tools run runs, Then 9router answers", async () => {
    httpStatus = 200;
    blockClaudeHome(clock.now() + 3_600_000);
    server.close();
    server = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "texto corrigido" } }] }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    httpBase = `http://127.0.0.1:${port}/v1`;

    const backends = parseAssistantConfig({
      backends: [
        { id: "claude-1" },
        {
          id: "9router",
          kind: "openai-http",
          baseUrl: httpBase,
          model: "nim-combo",
          classes: ["aux-no-tools"],
        },
      ],
    }).backends;
    const router = createBackendRouter({
      specs: () => backends,
      state: store.backends,
      clock,
      nineRouterKeychain: new MemKeychain(),
      claude: { ...fake.runnerOptions(), clock, runtimeDir, killGraceMs: 300 },
      agentCommand: null,
    });
    const result = await router.run(request());
    expect(result.ok).toBe(true);
    expect(result.backendId).toBe("9router");
    expect(result.text).toBe("texto corrigido");
    expect(fake.spawns()).toHaveLength(0);
  });

  function assistantTurnRequest(): RunnerRequest {
    const WA_SERVER = { command: "/bin/wa-mcp", args: [], env: {} };
    return {
      ...request(),
      prompt: "hello there",
      taskClass: "assistant-turn",
      mcpConfig: { wa: WA_SERVER },
      profile: buildAssistantProfile({
        home: "/home/owner",
        stateDir: "/home/owner/.wa-agent",
        workspaceDir: cwd,
        parentEnv: { PATH: process.env.PATH ?? "", HOME: "/home/owner" },
        extraEnv: fake.env,
        model: "sonnet",
        allowedTools: ["mcp__wa__wa_send_text"],
      }),
    };
  }

  it("Given claude-1 blocked by usage limit and 9router serving assistant-turn, When an assistant-turn runs, Then 9router answers in the same turn", async () => {
    httpStatus = 200;
    blockClaudeHome(clock.now() + 3_600_000);
    server.close();
    server = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "resposta via 9router" } }] }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    httpBase = `http://127.0.0.1:${port}/v1`;

    const backends = parseAssistantConfig({
      backends: [
        { id: "claude-1" },
        {
          id: "9router",
          kind: "openai-http",
          baseUrl: httpBase,
          model: "nim-combo",
          classes: ["assistant-turn", "aux-no-tools"],
        },
      ],
    }).backends;
    const router = createBackendRouter({
      specs: () => backends,
      state: store.backends,
      clock,
      nineRouterKeychain: new MemKeychain(),
      claude: { ...fake.runnerOptions(), clock, runtimeDir, killGraceMs: 300 },
      agentCommand: null,
    });
    const result = await router.run(assistantTurnRequest());
    expect(result.ok).toBe(true);
    expect(result.backendId).toBe("9router");
    expect(result.text).toBe("resposta via 9router");
    expect(fake.spawns()).toHaveLength(0);
  });

  it("Given 9router returning 503 and claude-1 free, When an aux-no-tools run runs, Then claude-1 answers in the same turn", async () => {
    httpStatus = 503;
    fake.setScenario(scenarios.success("resposta claude"));
    const backends = parseAssistantConfig({
      backends: [
        {
          id: "9router",
          kind: "openai-http",
          baseUrl: httpBase,
          model: "nim-combo",
          classes: ["aux-no-tools"],
        },
        { id: "claude-1" },
      ],
    }).backends;
    const router = createBackendRouter({
      specs: () => backends,
      state: store.backends,
      clock,
      nineRouterKeychain: new MemKeychain(),
      claude: { ...fake.runnerOptions(), clock, runtimeDir, killGraceMs: 300 },
      agentCommand: null,
    });
    const result = await router.run(request());
    expect(result.ok).toBe(true);
    expect(result.backendId).toBe("claude-1");
    expect(result.text).toBe("resposta claude");
    expect(fake.spawns()).toHaveLength(1);
  });
});
