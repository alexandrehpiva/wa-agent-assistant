import { describe, expect, it } from "vitest";
import type { CliDeps } from "../../src/cli/context.js";
import { buildProgram, runProgram } from "../../src/cli/program.js";
import { ASSISTANT_MODULES } from "../../src/modules.js";
import { createHarness } from "../helpers/cli-harness.js";

/** Real CLI with every module registered; `callModule` records the calls and returns canned answers. */
function setup(replies: Record<string, unknown> = {}) {
  const h = createHarness({ interactive: false });
  const calls: { method: string; input: unknown }[] = [];
  (h.deps.api as unknown as Record<string, unknown>).callModule = async (method: string, input: unknown) => {
    calls.push({ method, input });
    return replies[method] ?? {};
  };
  const run = async (...argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const deps: CliDeps = {
      ...h.deps,
      io: { ...h.deps.io, out: (t) => out.push(t), err: (t) => err.push(t) },
    };
    const code = await runProgram(buildProgram(deps, ASSISTANT_MODULES), deps, argv);
    return { code, out: out.join(""), err: err.join("") };
  };
  return { calls, run };
}

describe("wa surface with every module registered", () => {
  it("Given the registered modules, when asking for help, then every new group is listed", async () => {
    const { run } = setup();

    const help = await run("--help");

    for (const group of ["agent", "memory", "sessions", "transcribe", "install", "uninstall"]) {
      expect(help.out, group).toMatch(new RegExp(`^\\s+${group}\\b`, "m"));
    }
  });

  it("Given wa sessions, when listing, searching, showing, sending and creating, then each hits its route with the right input", async () => {
    const { calls, run } = setup({
      sessionsList: { sessions: [] },
      sessionsSearch: { results: [] },
      sessionsRead: { turns: [{ role: "user", at: null, text: "hello\u001b[31m" }], truncated: false },
      sessionsSend: { text: "done", sessionId: "s1" },
      sessionsCreate: { sessionId: "s2", name: "demo", resumeHint: "claude --resume s2", text: "ok" },
    });
    const id = "8f3c1d2e-0000-4000-8000-000000000000";

    await run("sessions", "list", "--query", "billing", "--limit", "5");
    await run("sessions", "search", "retry");
    const shown = await run("sessions", "show", id, "--max-chars", "400");
    await run("sessions", "send", id, "summarize", "--fork", "--delegated", "approve-each");
    await run("sessions", "send", id, "just read");
    await run("sessions", "new", "/tmp/demo", "scaffold", "--name", "demo");

    expect(calls).toEqual([
      { method: "sessionsList", input: { query: "billing", limit: 5 } },
      { method: "sessionsSearch", input: { query: "retry" } },
      { method: "sessionsRead", input: { sessionId: id, maxChars: 400 } },
      {
        method: "sessionsSend",
        input: { sessionId: id, text: "summarize", mode: "fork", delegated: "approve-each" },
      },
      {
        method: "sessionsSend",
        input: { sessionId: id, text: "just read", mode: "resume" },
      },
      {
        method: "sessionsCreate",
        input: { projectDir: "/tmp/demo", prompt: "scaffold", name: "demo" },
      },
    ]);
    expect(shown.out).not.toContain("\u001b");
  });

  it("Given an invalid delegated mode, when sending, then it is a usage error and nothing is called", async () => {
    const { calls, run } = setup();

    const res = await run("sessions", "send", "x", "text", "--delegated", "yolo");

    expect(res.code).toBe(2);
    expect(calls).toEqual([]);
  });

  it("Given wa agent, when enabling, disabling, approving, denying and reading the config, then each hits its route", async () => {
    const { calls, run } = setup({
      agentEnable: { enabled: true, running: true },
      agentDisable: { enabled: false },
      agentApprove: { id: "apr_1", outcome: "approved" },
      agentDeny: { id: "apr_2", outcome: "denied" },
      agentConfig: { enabled: true },
    });

    const enabled = await run("agent", "enable");
    await run("agent", "disable");
    const approved = await run("agent", "approve", "apr_1");
    await run("agent", "deny", "apr_2");
    const config = await run("agent", "config");

    expect(calls.map((c) => c.method)).toEqual([
      "agentEnable",
      "agentDisable",
      "agentApprove",
      "agentDeny",
      "agentConfig",
    ]);
    expect(enabled.out).toContain("enabled and running");
    expect(approved.out).toContain("apr_1: approved");
    expect(config.out).toContain('"enabled": true');
  });
});
