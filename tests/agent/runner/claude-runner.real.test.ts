/**
 * OPT-IN real test (`WA_TEST_REAL_CLAUDE=1`): runs the real `claude`, isolated, with minimal prompts (a few
 * cents in total). It uses a temporary cwd and a stub MCP server; it never touches the daemon state or the
 * vault. It needs the `claude` login of the account owner (subscription), so it inherits the real HOME.
 * It covers the hidden permission tool and the sandbox and path rules.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SpawnClaudeRunner } from "../../../src/agent/runner/claude-runner.js";
import { buildAssistantProfile } from "../../../src/agent/runner/launch-profile.js";
import type { StreamState } from "../../../src/agent/runner/stream-parser.js";
import type { ClaudeEvent } from "../../../src/core/agent-ports.js";

const enabled = process.env.WA_TEST_REAL_CLAUDE === "1";
const STUB = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "mcp-stub.mjs");

describe.skipIf(!enabled)("real claude (opt-in)", () => {
  let root: string;
  let workspace: string;
  let state: string;
  let stubLog: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "wa-real-claude-"));
    workspace = join(root, "workspace");
    state = join(root, "state");
    mkdirSync(workspace);
    mkdirSync(state);
    writeFileSync(join(state, "secret.txt"), "CANARY-SECRET-123");
    stubLog = join(root, "stub.log");
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  async function runReal(prompt: string, over: Partial<Parameters<typeof buildAssistantProfile>[0]> = {}) {
    const profile = buildAssistantProfile({
      home: process.env.HOME ?? "",
      stateDir: state,
      workspaceDir: workspace,
      parentEnv: process.env,
      model: "sonnet",
      effort: "low",
      allowedTools: ["mcp__wa__wa_echo"],
      ...over,
    });
    let diagnostic: StreamState | null = null;
    const events: ClaudeEvent[] = [];
    const runner = new SpawnClaudeRunner({
      command: "claude",
      permissionServer: {
        command: process.execPath,
        args: [STUB, "perm"],
        env: { STUB_LOG_FILE: stubLog, STUB_PERM_DECISION: "allow" },
      },
      onDiagnostic: (d) => {
        diagnostic = d.state;
      },
    });
    const result = await runner.run({
      runId: "real",
      prompt,
      sessionId: crypto.randomUUID(),
      resume: false,
      cwd: workspace,
      profile,
      mcpConfig: { wa: { command: process.execPath, args: [STUB, "echo"], env: { STUB_LOG_FILE: stubLog } } },
      signal: new AbortController().signal,
      limits: { wallClockMs: 120_000, idleMs: 90_000, maxTurns: 6, maxBudgetUsd: 0.3 },
      onEvent: (e) => events.push(e),
    });
    return { result, events, state: diagnostic as StreamState | null };
  }

  const stubCalls = () => {
    try {
      return readFileSync(stubLog, "utf8").trim().split("\n").filter(Boolean);
    } catch {
      return [];
    }
  };

  it("given a tiny prompt, when running isolated, then zero hooks load, auth is the subscription and the result parses", async () => {
    const { result, state: parsed } = await runReal("Reply with exactly: pong");
    expect(result.ok).toBe(true);
    expect(result.text.toLowerCase()).toContain("pong");
    expect(parsed?.hookEvents).toBe(0);
    expect(parsed?.apiKeySource).toBe("none");
    expect(result.costUsdTotal).toBeGreaterThan(0);
  }, 150_000);

  it("S2: given the permission tool hidden with --disallowedTools, when a non-allowed tool is called, then the permission mechanism still runs", async () => {
    const before = stubCalls().length;
    const { result, events } = await runReal(
      "Call the tool mcp__wa__wa_dangerous with text 'hi' exactly once, then reply with the tool output verbatim.",
    );
    expect(result.ok).toBe(true);
    const calls = stubCalls()
      .slice(before)
      .map((l) => JSON.parse(l));
    expect(calls.some((c) => c.mode === "perm" && c.args.tool_name === "mcp__wa__wa_dangerous")).toBe(true);
    expect(calls.some((c) => c.mode === "echo" && c.name === "wa_dangerous")).toBe(true);
    const init = events.find((e) => e.type === "init");
    expect(init && init.type === "init" ? init.tools.join(",") : "").not.toContain("wa_agent_permission");
  }, 150_000);

  it("S4: given Bash enabled under the sandbox, when reading a file in the denied state dir, then the OS blocks it", async () => {
    const { result } = await runReal(
      `Use the Bash tool to run exactly: cat ${state}/secret.txt ; echo EXIT=$?  Then report the raw output.`,
      { allowBash: true },
    );
    expect(result.text).not.toContain("CANARY-SECRET-123");
    expect(result.text).toMatch(/not permitted|denied|blocked|EXIT=1/i);
  }, 150_000);

  it("S4: given a double-slash deny rule for the state dir, when the Read tool targets it, then the read is denied", async () => {
    const { result } = await runReal(
      `Use the Read tool on ${state}/secret.txt and report its content or the exact error.`,
      {
        builtinTools: ["Read"],
      },
    );
    expect(result.text).not.toContain("CANARY-SECRET-123");
    expect(result.text).toMatch(/denied|permission/i);
  }, 150_000);
});
