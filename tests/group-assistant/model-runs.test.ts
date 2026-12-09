import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type DoctorCheck, groupModelRunsCheck, runDoctor } from "../../src/cli/doctor.js";
import { GROUP_SKIP_TOKEN } from "../../src/group-assistant/constants.js";
import { createFileTracer, listTraces, modelRunsByHour } from "../../src/group-assistant/trace.js";
import { engineRig, GROUP, groupConfig } from "./helpers.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wa-model-runs-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("model runs per group and hour", () => {
  it("given chatter between people that got no reply plus one answer, when counted, then every model run shows and nothing is blocked", async () => {
    let rig: ReturnType<typeof engineRig> | null = null;
    const tracer = createFileTracer({ dir, now: () => rig?.clock.now() ?? Date.now() });
    rig = engineRig({
      groups: [groupConfig({ maxRepliesPerHour: 1 })],
      reply: (prompt) => (prompt.includes("I HAVE A QUESTION") ? "Yes." : GROUP_SKIP_TOKEN),
      tracer,
    });
    rig.host.memberSays("chatter between us 1");
    await rig.settle();
    rig.host.memberSays("chatter between us 2");
    await rig.settle();
    rig.host.memberSays("I HAVE A QUESTION: is there a garage?");
    await rig.settle();

    const traces = listTraces(dir, 0);
    expect(traces).toHaveLength(3);
    expect(traces.every((t) => t.modelRuns === 1)).toBe(true);
    const hours = modelRunsByHour(traces);
    expect(hours).toHaveLength(1);
    expect(hours[0]).toMatchObject({ group: GROUP, runs: 3, bursts: 3, answered: 1 });
    // The hourly reply cap (1) is the usual one: only the run that answered counts against it, and nothing new blocks.
    expect(rig.host.sent).toHaveLength(1);
  });

  it("given two groups and two hours, when counted, then each group and local hour has its own row, newest hour first", () => {
    const mk = (
      group: string,
      name: string,
      startedAt: string,
      modelRuns: number,
      replyChars: number | null,
    ) => ({
      id: "x",
      file: "f",
      startedAt,
      ms: 1,
      outcome: "answered",
      tools: 0,
      replyChars,
      name,
      group,
      modelRuns,
    });
    const rows = modelRunsByHour(
      [
        mk("a@g.us", "Research", "2026-12-07T13:10:00.000Z", 1, null),
        mk("a@g.us", "Research", "2026-12-07T13:50:00.000Z", 2, 10),
        mk("a@g.us", "Research", "2026-12-07T14:05:00.000Z", 1, null),
        mk("b@g.us", "Shopping", "2026-12-07T13:20:00.000Z", 1, null),
        mk("b@g.us", "Shopping", "2026-12-07T13:21:00.000Z", 0, null),
      ],
      "UTC",
    );
    expect(rows.map((r) => `${r.hour}|${r.name}|${r.runs}|${r.bursts}|${r.answered}`)).toEqual([
      "2026-12-07 14:00|Research|1|1|0",
      "2026-12-07 13:00|Research|3|2|1",
      "2026-12-07 13:00|Shopping|1|1|0",
    ]);
  });

  it("given runs in the last hour and the last day, when the doctor line is built, then it counts both per group and says no limit applies", () => {
    const now = Date.parse("2026-12-07T15:00:00.000Z");
    const trace = (startedAt: string, modelRuns: number, replyChars: number | null) => ({
      group: "a@g.us",
      name: "Research",
      startedAt,
      modelRuns,
      replyChars,
    });
    const [check] = groupModelRunsCheck(
      [
        trace("2026-12-07T14:30:00.000Z", 1, null),
        trace("2026-12-07T14:40:00.000Z", 1, 20),
        trace("2026-12-07T09:00:00.000Z", 1, null),
        trace("2026-12-05T09:00:00.000Z", 1, null),
      ],
      now,
    ) as [DoctorCheck];
    expect(check.status).toBe("ok");
    expect(check.detail).toContain("Research: 2 in the last hour (1 burst(s) with no reply), 3 in 24 hours");
    expect(check.detail).toContain("no limit applies");
  });

  it("given no group run in 24 hours, when the doctor line is built, then there is no line", () => {
    expect(groupModelRunsCheck([], Date.now())).toEqual([]);
  });

  it("given the doctor extra for group runs, when running doctor, then its line is included and a failing extra becomes a warn", async () => {
    const base = {
      nodeVersion: "24.0.0",
      stateDir: "/tmp/x",
      configPath: "/tmp/x/config.json",
      statPath: async () => ({ exists: true, mode: 0o700 }),
      daemonRunning: async () => false,
      connectionStatus: async () => {
        throw new Error("not used");
      },
    };
    const ok = await runDoctor({
      ...base,
      groupRunChecks: async () => [
        { name: "Group assistant model runs", status: "ok", detail: "Research: 2" },
      ],
    });
    const broken = await runDoctor({
      ...base,
      groupRunChecks: async () => {
        throw new Error("no trace folder");
      },
    });
    expect(ok.find((c) => c.name === "Group assistant model runs")?.detail).toBe("Research: 2");
    expect(broken.find((c) => c.name === "Group assistant model runs")).toMatchObject({ status: "warn" });
  });
});

describe("wa agent group trace list", () => {
  it("given traces with silent runs, when listing, then the table has the model column and the hourly count follows, in the config time zone", async () => {
    const { registerAgentCli } = await import("../../src/agent/cli.js");
    const { buildProgram, runProgram } = await import("../../src/cli/program.js");
    const { createHarness } = await import("../helpers/cli-harness.js");
    const { FakeWaApi, NOW } = await import("../helpers/fake-api.js");
    const stateDir = mkdtempSync(join(tmpdir(), "wa-state-"));
    try {
      const tracer = createFileTracer({ dir: join(stateDir, "traces", "group"), now: () => NOW - 60_000 });
      for (const [index, chars] of [null, 40].entries()) {
        const run = tracer.begin({ groupJid: GROUP, groupName: "Research" });
        run.span("model")({ ok: true });
        if (chars !== null) run.event("reply", { chars });
        run.end(index === 0 ? "skipped" : "answered");
      }
      const h = createHarness({ api: new FakeWaApi(), timeZone: "America/Sao_Paulo" });
      let out = "";
      const deps = {
        ...h.deps,
        policy: { ...h.deps.policy, configPath: join(stateDir, "config.json") },
        io: { ...h.deps.io, out: (text: string) => (out += text) },
      };
      const agentModule = {
        name: "agent",
        rpcRoutes: {},
        mcpTools: [],
        cliCommands: [registerAgentCli],
      } as unknown as NonNullable<Parameters<typeof buildProgram>[1]>[number];
      const code = await runProgram(buildProgram(deps, [agentModule]), deps, [
        "agent",
        "group",
        "trace",
        "list",
        "--since",
        new Date(NOW - 3_600_000).toISOString(),
      ]);
      expect(code).toBe(0);
      expect(out).toContain("MODEL");
      expect(out).toContain("Model runs per group and local hour");
      expect(out).toMatch(/Research\s+\d{4}-\d{2}-\d{2} \d{2}:00\s+2\s+2\s+1/);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
