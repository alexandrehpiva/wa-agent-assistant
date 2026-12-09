import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerAgentCli } from "../../src/agent/cli.js";
import { buildProgram, runProgram } from "../../src/cli/program.js";
import type { RunTrace } from "../../src/core/agent-ports.js";
import { createHarness } from "../helpers/cli-harness.js";
import { FakeWaApi, NOW } from "../helpers/fake-api.js";

const SP = "America/Sao_Paulo";

const trace = (over: Partial<RunTrace> = {}): RunTrace => ({
  runId: "run_abc",
  trigger: "phone",
  model: "sonnet",
  startedAt: NOW - 60_000,
  endedAt: NOW - 55_000,
  durationMs: 5_000,
  status: "ok",
  failure: null,
  replyParts: 1,
  tools: [{ name: "mcp__wa__wa_get_messages", outcome: "ok", durationMs: 700, at: NOW - 59_000 }],
  ...over,
});

describe("wa agent trace", () => {
  const savedTz = process.env.TZ;
  beforeEach(() => {
    process.env.TZ = "UTC";
  });
  afterEach(() => {
    if (savedTz === undefined) delete process.env.TZ;
    else process.env.TZ = savedTz;
  });

  async function run(
    traces: RunTrace[],
    ...argv: string[]
  ): Promise<{ code: number; out: string; calls: unknown[] }> {
    const calls: unknown[] = [];
    const api = new FakeWaApi();
    Object.assign(api, {
      callModule: async (method: string, input: unknown) => {
        calls.push([method, input]);
        return traces;
      },
    });
    const h = createHarness({ api, timeZone: SP });
    const agentModule = {
      name: "agent",
      rpcRoutes: {},
      mcpTools: [],
      cliCommands: [registerAgentCli],
    } as unknown as NonNullable<Parameters<typeof buildProgram>[1]>[number];
    let out = "";
    const deps = { ...h.deps, io: { ...h.deps.io, out: (text: string) => (out += text) } };
    const code = await runProgram(buildProgram(deps, [agentModule]), deps, ["agent", "trace", ...argv]);
    return { code, out, calls };
  }

  it("Given two runs, When `wa agent trace list -n 5`, Then rows show local time, trigger, duration, tools and reply, and the limit goes to the daemon", async () => {
    const r = await run(
      [trace(), trace({ runId: "run_def", replyParts: 0, status: "error", failure: "timeout" })],
      "list",
      "-n",
      "5",
    );

    expect(r.code).toBe(0);
    expect(r.out).toContain("run_abc");
    expect(r.out).toContain("2026-11-20 08:59:00");
    expect(r.out).toContain("sent (1)");
    expect(r.out).toContain("error (timeout)");
    expect(r.calls[0]).toMatchObject(["agentTraces", { limit: 5 }]);
  });

  it("Given no runs, When `wa agent trace list`, Then it says there are none", async () => {
    const r = await run([], "list");

    expect(r.out).toContain("No runs in that period.");
  });

  it("Given a run, When `wa agent trace show run_abc`, Then the timeline lists each tool and asks the daemon for that id", async () => {
    const r = await run([trace()], "show", "run_abc");

    expect(r.out).toContain("reply      sent (1 part(s))");
    expect(r.out).toContain("mcp__wa__wa_get_messages  ok  0.7s");
    expect(r.calls[0]).toEqual(["agentTraces", { runId: "run_abc" }]);
  });

  it("Given an id that does not exist, When `wa agent trace show nope`, Then it fails with the way to list runs", async () => {
    const r = await run([], "show", "nope");

    expect(r.code).not.toBe(0);
  });
});
