import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SpawnAgentCliRunner } from "../../../src/agent/runner/agent-cli-runner.js";
import { buildAssistantProfile } from "../../../src/agent/runner/launch-profile.js";
import type { ClaudeRunRequest } from "../../../src/core/agent-ports.js";
import { FakeAgentProcess } from "../../helpers/fake-agent-runner.js";
import { ev } from "../../helpers/fake-claude-runner.js";
import { FakeClock } from "../../helpers/fake-clock.js";

const SESSION = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const LIMITS = { wallClockMs: 10_000, idleMs: 5_000, maxTurns: 3, maxBudgetUsd: 0.25 };

let fake: FakeAgentProcess;
let workspace: string;

beforeEach(() => {
  fake = new FakeAgentProcess();
  workspace = mkdtempSync(join(tmpdir(), "agent-ws-"));
});
afterEach(() => {
  fake.cleanup();
  rmSync(workspace, { recursive: true, force: true });
});

function request(over: Partial<ClaudeRunRequest> = {}): ClaudeRunRequest {
  return {
    runId: "run-agent-1",
    prompt: "diga ok",
    sessionId: SESSION,
    resume: true,
    cwd: workspace,
    profile: buildAssistantProfile({
      home: "/home/owner",
      stateDir: "/home/owner/.wa-agent",
      workspaceDir: workspace,
      parentEnv: { PATH: process.env.PATH ?? "", HOME: "/home/owner" },
      extraEnv: { ...fake.runnerOptions(workspace).env } as Record<string, string>,
      model: "sonnet",
      allowedTools: [],
    }),
    signal: new AbortController().signal,
    limits: LIMITS,
    ...over,
  };
}

describe("SpawnAgentCliRunner", () => {
  it("Given a successful agent stream, when running in ask mode, then the text and session id are parsed", async () => {
    fake.setScenario({
      steps: [
        ev.init({ apiKeySource: "login", tools: [] }),
        ev.text("ok"),
        ev.result({ result: "ok", num_turns: 1 }),
      ],
    });
    const runner = new SpawnAgentCliRunner({
      ...fake.runnerOptions(workspace),
      clock: new FakeClock(),
      killGraceMs: 300,
    });
    const result = await runner.run(request());
    expect(result).toMatchObject({ ok: true, text: "ok", sessionId: SESSION });
  });

  it("Given a text callback and an agent that sends no partial text, when running, then the answer comes whole and the flag is not added", async () => {
    fake.setScenario({
      steps: [
        ev.init({ apiKeySource: "login" }),
        ev.text("whole block"),
        ev.result({ result: "whole block" }),
      ],
    });
    const deltas: unknown[] = [];
    const runner = new SpawnAgentCliRunner({
      ...fake.runnerOptions(workspace),
      clock: new FakeClock(),
      killGraceMs: 300,
    });
    const result = await runner.run(request({ onTextDelta: (d) => deltas.push(d) }));
    expect(result).toMatchObject({ ok: true, text: "whole block" });
    expect(deltas).toEqual([]);
    expect(fake.record().argv).not.toContain("--include-partial-messages");
  });

  it("Given stderr saying not logged in, when the process exits, then the failure is not_logged_in", async () => {
    fake.setScenario({ steps: [{ stderr: "Error: Not logged in\n" }, { exit: 1 }] });
    const runner = new SpawnAgentCliRunner({
      ...fake.runnerOptions(workspace),
      clock: new FakeClock(),
      killGraceMs: 300,
    });
    const result = await runner.run(request());
    expect(result.ok).toBe(false);
    expect(result.failure).toBe("not_logged_in");
  });

  it("Given the runner spawns the agent, when recording argv, then it has ask/stream-json/workspace and forbids force/yolo/api-key", async () => {
    fake.setScenario({
      steps: [ev.init({ apiKeySource: "login" }), ev.result({ result: "ok" })],
    });
    const opts = fake.runnerOptions(workspace);
    const runner = new SpawnAgentCliRunner({ ...opts, killGraceMs: 300 });
    await runner.run(
      request({
        profile: buildAssistantProfile({
          home: "/home/owner",
          stateDir: "/home/owner/.wa-agent",
          workspaceDir: workspace,
          parentEnv: { PATH: process.env.PATH ?? "", HOME: "/home/owner" },
          extraEnv: opts.env,
          model: "sonnet",
          allowedTools: [],
        }),
      }),
    );
    const { argv } = fake.record();
    expect(argv).toContain("-p");
    expect(argv).toContain("--output-format");
    expect(argv[argv.indexOf("--output-format") + 1]).toBe("stream-json");
    expect(argv).toContain("--mode");
    expect(argv[argv.indexOf("--mode") + 1]).toBe("ask");
    expect(argv).toContain("--workspace");
    expect(argv[argv.indexOf("--workspace") + 1]).toBe(workspace);
    expect(argv).not.toContain("--force");
    expect(argv).not.toContain("--yolo");
    expect(argv).not.toContain("--api-key");
  });

  it("Given a workDir that already exists as 0755, when running, then it is chmodded to 0700", async () => {
    const loose = join(workspace, "loose");
    mkdirSync(loose, { mode: 0o755 });
    fake.setScenario({ steps: [ev.init(), ev.result({ result: "ok" })] });
    const runner = new SpawnAgentCliRunner({ ...fake.runnerOptions(loose), killGraceMs: 300 });
    await runner.run(
      request({
        profile: buildAssistantProfile({
          home: "/home/owner",
          stateDir: "/home/owner/.wa-agent",
          workspaceDir: loose,
          parentEnv: { PATH: process.env.PATH ?? "", HOME: "/home/owner" },
          extraEnv: fake.runnerOptions(loose).env,
          model: "sonnet",
          allowedTools: [],
        }),
      }),
    );
    expect(statSync(loose).mode & 0o777).toBe(0o700);
  });

  const WA_MCP = {
    wa: {
      command: "/opt/homebrew/bin/node",
      args: ["/tmp/wa-mcp.js", "--profile", "assistant"],
      env: { WA_RUN_TOKEN: "tok" },
    },
  };

  it("Given assistant-turn with mcpConfig.wa, when running, then agent gets approve-mcps and sandbox but never force, and mcp.json exists only during the run", async () => {
    fake.setScenario({
      steps: [
        ev.init({ apiKeySource: "login" }),
        ev.text("reply from agent"),
        ev.result({ result: "reply from agent" }),
      ],
    });
    const runner = new SpawnAgentCliRunner({ ...fake.runnerOptions(workspace), killGraceMs: 300 });
    const result = await runner.run(request({ mcpConfig: WA_MCP }));
    expect(result).toMatchObject({ ok: true, text: "reply from agent" });
    const rec = fake.record();
    expect(rec.argv).toContain("--approve-mcps");
    expect(rec.argv[rec.argv.indexOf("--sandbox") + 1]).toBe("enabled");
    expect(rec.argv).not.toContain("--force");
    expect(rec.argv).not.toContain("--yolo");
    expect(rec.argv).not.toContain("--mode");
    const during = JSON.parse(rec.mcpJson ?? "null") as {
      mcpServers: { wa: { env: { WA_RUN_TOKEN: string } } };
    };
    expect(during.mcpServers.wa.env.WA_RUN_TOKEN).toBe("tok");
    expect(existsSync(join(workspace, ".cursor", "mcp.json"))).toBe(false);
  });

  it("Given the agent fails with an error exit, when the run ends, then the token file is gone as well", async () => {
    fake.setScenario({ steps: [{ stderr: "boom\n" }, { exit: 2 }] });
    const runner = new SpawnAgentCliRunner({ ...fake.runnerOptions(workspace), killGraceMs: 300 });
    const result = await runner.run(request({ mcpConfig: WA_MCP }));
    expect(result.ok).toBe(false);
    expect(existsSync(join(workspace, ".cursor", "mcp.json"))).toBe(false);
  });

  it("Given a stale mcp.json from a crashed run, when an aux run starts, then it is removed before spawning", async () => {
    mkdirSync(join(workspace, ".cursor"), { recursive: true });
    writeFileSync(join(workspace, ".cursor", "mcp.json"), '{"stale":true}');
    fake.setScenario({ steps: [ev.init(), ev.result({ result: "ok" })] });
    const runner = new SpawnAgentCliRunner({ ...fake.runnerOptions(workspace), killGraceMs: 300 });
    await runner.run(request());
    expect(fake.record().mcpJson).toBeNull();
  });

  it("Given an existing conversation, when running, then it resumes that chat and does not create one", async () => {
    fake.setScenario({ knownChats: [SESSION], steps: [ev.init(), ev.result({ result: "ok" })] });
    const runner = new SpawnAgentCliRunner({ ...fake.runnerOptions(workspace), killGraceMs: 300 });
    const result = await runner.run(request({ resume: true }));
    expect(result.ok).toBe(true);
    expect(fake.createChatRecord()).toBeNull();
    const { argv } = fake.record();
    expect(argv[argv.indexOf("--resume") + 1]).toBe(SESSION);
  });

  it("Given a new conversation, when running, then agent create-chat comes first and its id is resumed and returned", async () => {
    const created = "99999999-8888-4777-8666-555555555555";
    fake.setScenario({
      knownChats: [created],
      createChatId: created,
      steps: [ev.init(), ev.result({ result: "ok" })],
    });
    const runner = new SpawnAgentCliRunner({ ...fake.runnerOptions(workspace), killGraceMs: 300 });
    const result = await runner.run(request({ resume: false }));
    expect(result).toMatchObject({ ok: true, sessionId: created });
    expect(fake.createChatRecord()?.argv).toContain("create-chat");
    const { argv } = fake.record();
    expect(argv[argv.indexOf("--resume") + 1]).toBe(created);
    expect(argv).not.toContain(SESSION);
  });

  it("Given a new conversation, when create-chat fails, then the run fails with spawn_error and the agent never runs", async () => {
    fake.setScenario({ createChatFails: true, steps: [ev.init(), ev.result({ result: "ok" })] });
    const runner = new SpawnAgentCliRunner({ ...fake.runnerOptions(workspace), killGraceMs: 300 });
    const result = await runner.run(request({ resume: false }));
    expect(result).toMatchObject({ ok: false, failure: "spawn_error" });
    expect(fake.spawnCount()).toBe(0);
  });

  it("Given a valid result and a stderr warning that mentions quota, when the process exits 0, then the answer is kept", async () => {
    fake.setScenario({
      steps: [
        { stderr: "warning: quota nearly reached, rate limit soon\n" },
        ev.init({ apiKeySource: "login" }),
        ev.result({ result: "good reply" }),
      ],
    });
    const runner = new SpawnAgentCliRunner({ ...fake.runnerOptions(workspace), killGraceMs: 300 });
    const result = await runner.run(request());
    expect(result).toMatchObject({ ok: true, text: "good reply" });
    expect(result.failure).toBeUndefined();
  });

  it("Given a model answer that says not logged in, when the result is not an error, then it is not a login failure", async () => {
    fake.setScenario({
      steps: [
        ev.init({ apiKeySource: "login" }),
        ev.result({ result: "Se aparecer 'not logged in', rode agent login." }),
      ],
    });
    const runner = new SpawnAgentCliRunner({ ...fake.runnerOptions(workspace), killGraceMs: 300 });
    const result = await runner.run(request());
    expect(result.ok).toBe(true);
    expect(result.failure).toBeUndefined();
  });
});
