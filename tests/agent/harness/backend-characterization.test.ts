/**
 * Characterization tests: they freeze what each backend receives today (argv, environment, stdin and MCP
 * configuration). The Claude path is the one that must not break; the Cursor Agent (`agent-cli`) path is frozen only to
 * document its gap.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createClaudeCliRouter } from "../../../src/agent/backends/index.js";
import { OpenAiHttpBackend } from "../../../src/agent/backends/openai-http-backend.js";
import { assistantPersona, groupAssistantPersona } from "../../../src/agent/prompt.js";
import { SpawnAgentCliRunner } from "../../../src/agent/runner/agent-cli-runner.js";
import { type RunnerRequest, SpawnClaudeRunner } from "../../../src/agent/runner/claude-runner.js";
import {
  buildAssistantProfile,
  buildGroupProfile,
  GROUP_BROWSER_SERVER_NAME,
  PERMISSION_TOOL,
} from "../../../src/agent/runner/launch-profile.js";
import { SqliteAgentStore } from "../../../src/agent/store/agent-store.js";
import type { LaunchProfile } from "../../../src/core/agent-ports.js";
import { type BackendSpec, HOME_BACKEND_ID } from "../../../src/policy/assistant-config-schema.js";
import { FAKE_AGENT_PATH, FakeAgentProcess } from "../../helpers/fake-agent-runner.js";
import { ev, FakeClaudeProcess, scenarios } from "../../helpers/fake-claude-runner.js";
import { FakeClock } from "../../helpers/fake-clock.js";

const SESSION = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const LIMITS = { wallClockMs: 10_000, idleMs: 5_000, maxTurns: 7, maxBudgetUsd: 0.25 };
const WA_SERVER = {
  command: "/bin/wa-mcp",
  args: ["--profile", "assistant"],
  env: { WA_RUN_TOKEN: "run-t" },
};
const PERM_SERVER = { command: "/bin/wa-perm", args: [], env: { WA_RUN_TOKEN: "run-t" } };
const TURN_PROMPT = "<owner_request>what time is it?</owner_request>";
/** Variables macOS injects into every child process; they do not come from the profile. */
const OS_INJECTED_ENV = new Set(["__CF_USER_TEXT_ENCODING"]);
/** Parent environment with provider credentials the profile must drop. */
const PARENT_ENV = {
  PATH: process.env.PATH ?? "/usr/bin",
  HOME: "/home/owner",
  ANTHROPIC_API_KEY: "parent-anthropic-key",
  ANTHROPIC_BASE_URL: "http://parent.invalid",
  CURSOR_API_KEY: "parent-cursor-key",
  SOME_OTHER_VAR: "x",
};
const MODEL_OPTS = { model: "sonnet", effort: "high" as const, fallbackModel: "haiku" };

let claudeFake: FakeClaudeProcess;
let agentFake: FakeAgentProcess;
let cwd: string;

beforeEach(() => {
  claudeFake = new FakeClaudeProcess();
  agentFake = new FakeAgentProcess();
  cwd = mkdtempSync(join(tmpdir(), "harness-char-"));
});
afterEach(() => {
  claudeFake.cleanup();
  agentFake.cleanup();
  rmSync(cwd, { recursive: true, force: true });
});

/** The main assistant profile as `runtime.buildLaunch` builds it (src/agent/runtime.ts, the branch without `group`). */
function ownerProfile(extraEnv: Record<string, string>, over: { noTools?: boolean } = {}): LaunchProfile {
  return buildAssistantProfile({
    home: "/home/owner",
    stateDir: "/home/owner/.wa-agent",
    parentEnv: PARENT_ENV,
    extraEnv: { ...extraEnv, ANTHROPIC_AUTH_TOKEN: "smuggled", CLAUDE_CODE_USE_BEDROCK: "1" },
    ...MODEL_OPTS,
    workspaceDir: cwd,
    builtinTools: over.noTools ? [] : ["WebSearch", "WebFetch"],
    allowBash: false,
    allowedTools: ["mcp__wa__wa_chats_list"],
    appendSystemPrompt: assistantPersona(),
    permissionMode: "auto",
    accountDirs: ["/accounts/claude-2"],
  });
}

/** The group profile as `runtime.buildLaunch` builds it (the `group` branch, with browser and list). */
function groupProfile(extraEnv: Record<string, string>): LaunchProfile {
  return buildGroupProfile({
    home: "/home/owner",
    stateDir: "/home/owner/.wa-agent",
    parentEnv: PARENT_ENV,
    extraEnv,
    ...MODEL_OPTS,
    appendSystemPrompt: groupAssistantPersona(true, true),
    accountDirs: ["/accounts/claude-2"],
    browser: true,
    list: true,
  });
}

function baseRequest(profile: LaunchProfile, over: Partial<RunnerRequest> = {}): RunnerRequest {
  return {
    runId: "run-char-1",
    prompt: TURN_PROMPT,
    sessionId: SESSION,
    resume: false,
    cwd,
    profile,
    signal: new AbortController().signal,
    limits: LIMITS,
    ...over,
  };
}

/** Replaces long or volatile argv values with markers so the frozen result reads as documentation. */
function shape(argv: readonly string[]): string[] {
  const out = [...argv];
  for (const flag of ["--append-system-prompt", "--settings", "--mcp-config", "--allowedTools"]) {
    const idx = out.indexOf(flag);
    if (idx >= 0 && flag !== "--allowedTools") out[idx + 1] = `<${flag.slice(2)}>`;
  }
  return out;
}

function flagValue(argv: readonly string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  return idx >= 0 ? argv[idx + 1] : undefined;
}

function childEnvKeys(keys: readonly string[]): string[] {
  return keys.filter((key) => !OS_INJECTED_ENV.has(key) && !key.startsWith("FAKE_"));
}

describe("characterization: Claude CLI, main assistant turn", () => {
  it("Given the main profile on a queue account, When the runner launches claude, Then argv, environment, stdin and MCP are the frozen ones", async () => {
    claudeFake.setScenario(scenarios.success("ok"));
    const profile = ownerProfile(claudeFake.env);
    const runner = new SpawnClaudeRunner({
      ...claudeFake.runnerOptions(),
      runtimeDir: cwd,
      claudeConfigDir: "/accounts/claude-2",
      killGraceMs: 300,
    });

    const result = await runner.run(
      baseRequest(profile, { mcpConfig: { wa: WA_SERVER }, permissionServer: PERM_SERVER }),
    );

    expect(result.ok).toBe(true);
    const rec = claudeFake.record();
    expect(shape(rec.argv)).toEqual([
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--setting-sources",
      "",
      "--strict-mcp-config",
      "--disable-slash-commands",
      "--model",
      "sonnet",
      "--effort",
      "high",
      "--fallback-model",
      "haiku",
      "--tools",
      "WebSearch,WebFetch",
      "--permission-mode",
      "auto",
      "--permission-prompt-tool",
      PERMISSION_TOOL,
      "--allowedTools",
      "mcp__wa__wa_chats_list",
      "--disallowedTools",
      PERMISSION_TOOL,
      "--append-system-prompt",
      "<append-system-prompt>",
      "--settings",
      "<settings>",
      "--mcp-config",
      "<mcp-config>",
      "--session-id",
      SESSION,
      "--max-turns",
      "7",
      "--max-budget-usd",
      "0.25",
    ]);
    // The whole persona goes as the system prompt; the turn goes through stdin only.
    expect(flagValue(rec.argv, "--append-system-prompt")).toBe(assistantPersona());
    expect(rec.stdin).toBe(TURN_PROMPT);
    expect(rec.argv.join(" ")).not.toContain("what time is it");
    // The deny rules, the sandbox and the hook refusal stay in `--settings`.
    expect(JSON.parse(flagValue(rec.argv, "--settings") ?? "{}")).toEqual(profile.settings);
    // The run's MCP: only `wa` (assistant profile) and `wa-perm`.
    expect(rec.mcpConfig).toEqual({ mcpServers: { wa: WA_SERVER, "wa-perm": PERM_SERVER } });
    // Environment by allowlist; provider credentials from the parent and from `extraEnv` never pass; the account comes last.
    expect(childEnvKeys(rec.envKeys)).toEqual(["CLAUDE_CONFIG_DIR", "HOME", "MCP_TIMEOUT", "PATH"]);
    expect(rec.configDir).toBe("/accounts/claude-2");
  });

  it("Given the ~/.claude account (configDir null) and a resume, When the runner launches claude, Then there is no CLAUDE_CONFIG_DIR and argv uses --resume", async () => {
    claudeFake.setScenario(scenarios.success("ok"));
    const runner = new SpawnClaudeRunner({
      ...claudeFake.runnerOptions(),
      runtimeDir: cwd,
      killGraceMs: 300,
    });

    await runner.run(
      baseRequest(ownerProfile(claudeFake.env), { resume: true, mcpConfig: { wa: WA_SERVER } }),
    );

    const rec = claudeFake.record();
    expect(rec.configDir).toBeNull();
    expect(childEnvKeys(rec.envKeys)).toEqual(["HOME", "MCP_TIMEOUT", "PATH"]);
    expect(flagValue(rec.argv, "--resume")).toBe(SESSION);
    expect(rec.argv).not.toContain("--session-id");
  });

  it("Given a run without tools (card, voice correction), When the runner launches claude, Then the same persona is sent and the MCP stays empty", async () => {
    claudeFake.setScenario(scenarios.success("ok"));
    const runner = new SpawnClaudeRunner({
      ...claudeFake.runnerOptions(),
      runtimeDir: cwd,
      killGraceMs: 300,
    });

    await runner.run(
      baseRequest(ownerProfile(claudeFake.env, { noTools: true }), { taskClass: "aux-no-tools" }),
    );

    const rec = claudeFake.record();
    expect(flagValue(rec.argv, "--tools")).toBe("");
    expect(flagValue(rec.argv, "--append-system-prompt")).toBe(assistantPersona());
    expect(rec.mcpConfig).toEqual({ mcpServers: {} });
  });
});

describe("characterization: Claude CLI, group turn", () => {
  it("Given the group profile with browser and list, When the runner launches claude, Then only web and the browser HTTP MCP, in dontAsk and without a permission tool", async () => {
    claudeFake.setScenario({
      steps: [
        ev.init({ mcp_servers: [{ name: GROUP_BROWSER_SERVER_NAME, status: "connected" }] }),
        ev.text("ok"),
        ev.result({ result: "ok" }),
      ],
    });
    const runner = new SpawnClaudeRunner({
      ...claudeFake.runnerOptions(),
      runtimeDir: cwd,
      killGraceMs: 300,
    });

    const result = await runner.run(
      baseRequest(groupProfile(claudeFake.env), {
        taskClass: "aux-no-tools",
        groupBrowser: { url: "http://127.0.0.1:1/mcp", token: "group-run-token" },
      }),
    );

    expect(result.ok).toBe(true);
    const rec = claudeFake.record();
    expect(shape(rec.argv).slice(0, 18)).toEqual([
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--setting-sources",
      "",
      "--strict-mcp-config",
      "--disable-slash-commands",
      "--model",
      "sonnet",
      "--effort",
      "high",
      "--fallback-model",
      "haiku",
      "--tools",
      "WebSearch,WebFetch",
      "--permission-mode",
      "dontAsk",
    ]);
    expect(rec.argv).toContain("--no-session-persistence");
    expect(rec.argv).not.toContain("--permission-prompt-tool");
    expect(flagValue(rec.argv, "--append-system-prompt")).toBe(groupAssistantPersona(true, true));
    const allowed = (flagValue(rec.argv, "--allowedTools") ?? "").split(",");
    expect(allowed.slice(0, 2)).toEqual(["WebSearch", "WebFetch"]);
    expect(
      allowed.every(
        (tool) => tool === "WebSearch" || tool === "WebFetch" || tool.startsWith("mcp__gbrowser__"),
      ),
    ).toBe(true);
    expect(rec.mcpConfig).toEqual({
      mcpServers: {
        [GROUP_BROWSER_SERVER_NAME]: {
          type: "http",
          url: "http://127.0.0.1:1/mcp",
          headers: { Authorization: "Bearer group-run-token" },
        },
      },
    });
    expect(rec.stdin).toBe(TURN_PROMPT);
    expect(childEnvKeys(rec.envKeys)).toEqual(["HOME", "MCP_TIMEOUT", "PATH"]);
  });
});

describe("characterization: Cursor Agent (agent-cli), current behavior", () => {
  function agentRunner(model: string | null = "cursor-model") {
    return new SpawnAgentCliRunner({
      ...agentFake.runnerOptions(cwd),
      ...(model ? { model } : {}),
      clock: new FakeClock(),
      killGraceMs: 300,
    });
  }

  it("Given the main profile with the persona, When agent-cli runs an assistant-turn, Then argv is the Cursor one and the persona does not arrive (neither argv nor stdin)", async () => {
    agentFake.setScenario({
      steps: [ev.init({ apiKeySource: "login" }), ev.text("ok"), ev.result({ result: "ok" })],
    });

    const result = await agentRunner().run(
      baseRequest(ownerProfile(agentFake.env), { resume: true, mcpConfig: { wa: WA_SERVER } }),
    );

    expect(result.ok).toBe(true);
    const rec = agentFake.record() as ReturnType<FakeAgentProcess["record"]> & { envKeys: string[] };
    expect(rec.argv.map((a) => a.replace(cwd, "<workDir>"))).toEqual([
      "-p",
      "--output-format",
      "stream-json",
      "--trust",
      "--workspace",
      "<workDir>",
      "--approve-mcps",
      "--sandbox",
      "enabled",
      "--model",
      "cursor-model",
      "--resume",
      SESSION,
    ]);
    expect(rec.stdin).toBe(TURN_PROMPT);
    expect(rec.stdin).not.toContain(assistantPersona().slice(0, 60));
    expect(rec.argv.join(" ")).not.toContain(assistantPersona().slice(0, 60));
    // None of the Claude profile's locks reaches the Cursor Agent.
    for (const flag of ["--strict-mcp-config", "--permission-prompt-tool", "--settings", "--tools"]) {
      expect(rec.argv).not.toContain(flag);
    }
    // The `wa` MCP goes through `<workDir>/.cursor/mcp.json`, deleted when the run ends.
    expect(JSON.parse(rec.mcpJson ?? "{}")).toEqual({ mcpServers: { wa: WA_SERVER } });
    expect(existsSync(join(cwd, ".cursor", "mcp.json"))).toBe(false);
    expect(childEnvKeys(rec.envKeys)).toEqual(["HOME", "MCP_TIMEOUT", "PATH"]);
  });

  it("Given a run without MCP (aux-no-tools), When agent-cli runs, Then it starts in --mode ask", async () => {
    agentFake.setScenario({ steps: [ev.init({ apiKeySource: "login" }), ev.result({ result: "ok" })] });

    await agentRunner(null).run(
      baseRequest(ownerProfile(agentFake.env, { noTools: true }), { resume: true }),
    );

    const rec = agentFake.record();
    expect(rec.argv).toContain("--mode");
    expect(flagValue(rec.argv, "--mode")).toBe("ask");
    expect(rec.argv).not.toContain("--approve-mcps");
    expect(rec.argv).not.toContain("--model");
  });

  it("Given a turn with an image, When agent-cli receives it, Then it fails with spawn_error without spawning a process", async () => {
    const result = await agentRunner().run(
      baseRequest(ownerProfile(agentFake.env), {
        resume: true,
        images: [{ mediaType: "image/png", data: "iVBORw0KGgo=" }],
      }),
    );

    expect(result.failure).toBe("spawn_error");
    expect(agentFake.spawnCount()).toBe(0);
  });
});

describe("characterization: OpenAI HTTP (9router, text only)", () => {
  let server: Server;
  let baseUrl: string;
  let lastBody = "";
  let lastAuth: string | undefined;

  beforeEach(async () => {
    server = createServer((req, res) => {
      lastAuth = req.headers.authorization;
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        lastBody = Buffer.concat(chunks).toString("utf8");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content: "reply" } }] }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  });
  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("Given the main profile with persona and MCP, When openai-http runs, Then it sends only the turn as a user message, without system prompt and without tools", async () => {
    const keychain = { read: () => "nine-key", write: () => {}, exists: () => true, remove: () => {} };
    const backend = new OpenAiHttpBackend(
      {
        id: "nine",
        kind: "openai-http",
        baseUrl,
        model: "cu/default",
        keyRef: "keychain:9router",
        classes: ["assistant-turn"],
      },
      { keychain, clock: new FakeClock() },
    );

    const result = await backend.run(baseRequest(ownerProfile({}), { mcpConfig: { wa: WA_SERVER } }));

    expect(result).toMatchObject({ ok: true, text: "reply", costUsdDelta: 0 });
    expect(JSON.parse(lastBody)).toEqual({
      model: "cu/default",
      messages: [{ role: "user", content: TURN_PROMPT }],
      stream: false,
    });
    expect(lastAuth).toBe("Bearer nine-key");
  });
});

describe("characterization: queue selection (BackendRouter)", () => {
  let store: SqliteAgentStore;
  let clock: FakeClock;

  beforeEach(() => {
    clock = new FakeClock();
    store = new SqliteAgentStore({ path: ":memory:", clock });
  });
  afterEach(() => store.close());

  function specs(): BackendSpec[] {
    return [
      {
        id: "cursor-agent",
        kind: "agent-cli",
        workDir: cwd,
        command: null,
        model: null,
        classes: ["assistant-turn", "aux-no-tools"],
      },
      {
        id: HOME_BACKEND_ID,
        kind: "claude-cli",
        configDir: null,
        classes: ["assistant-turn", "aux-no-tools"],
      },
    ];
  }

  function router() {
    return createClaudeCliRouter({
      specs,
      state: store.backends,
      clock,
      runner: { ...claudeFake.runnerOptions(), clock, killGraceMs: 300 },
      agentCommand: process.execPath,
      agent: { commandPrefixArgs: [FAKE_AGENT_PATH] },
    });
  }

  it("Given agent-cli ahead of Claude in the queue, When a group turn arrives, Then the router skips agent-cli and Claude answers", async () => {
    claudeFake.setScenario(scenarios.success("group ok"));
    agentFake.setScenario({ steps: [ev.result({ result: "should not run" })] });

    const result = await router().run(
      baseRequest(groupProfile({ ...claudeFake.env, ...agentFake.env }), { taskClass: "aux-no-tools" }),
    );

    expect(result.ok).toBe(true);
    expect(result.backendId).toBe(HOME_BACKEND_ID);
    expect(agentFake.spawnCount()).toBe(0);
  });

  it("Given agent-cli ahead of Claude in the queue, When a main assistant turn arrives, Then agent-cli answers (the queue order decides)", async () => {
    claudeFake.setScenario(scenarios.success("claude"));
    agentFake.setScenario({
      steps: [ev.init({ apiKeySource: "login" }), ev.text("cursor"), ev.result({ result: "cursor" })],
    });

    const result = await router().run(
      baseRequest(ownerProfile({ ...claudeFake.env, ...agentFake.env }), { mcpConfig: { wa: WA_SERVER } }),
    );

    expect(result.backendId).toBe("cursor-agent");
    expect(claudeFake.spawns()).toHaveLength(0);
  });
});
