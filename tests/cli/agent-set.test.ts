import { describe, expect, it } from "vitest";
import { registerAgentCli } from "../../src/agent/cli.js";
import { buildProgram, runProgram } from "../../src/cli/program.js";
import { createHarness } from "../helpers/cli-harness.js";
import { FakeWaApi } from "../helpers/fake-api.js";

async function run(
  reply: unknown,
  ...argv: string[]
): Promise<{ code: number; out: string; err: string; calls: unknown[] }> {
  const calls: unknown[] = [];
  const api = new FakeWaApi();
  Object.assign(api, {
    callModule: async (method: string, input: unknown) => {
      calls.push([method, input]);
      return reply;
    },
  });
  const h = createHarness({ api });
  const agentModule = {
    name: "agent",
    rpcRoutes: {},
    mcpTools: [],
    cliCommands: [registerAgentCli],
  } as unknown as NonNullable<Parameters<typeof buildProgram>[1]>[number];
  let out = "";
  let err = "";
  const deps = {
    ...h.deps,
    io: { ...h.deps.io, out: (text: string) => (out += text), err: (text: string) => (err += text) },
  };
  const code = await runProgram(buildProgram(deps, [agentModule]), deps, ["agent", "set", ...argv]);
  return { code, out, err, calls };
}

const KEY = "assistant.limits.runsPerHour";

describe("wa agent set", () => {
  it("Given a number inside the range, When `wa agent set <key> 200`, Then the daemon route gets the key and the number and the answer says the change was applied", async () => {
    const r = await run({ key: KEY, previous: 20, value: 200, changed: true }, KEY, "200");

    expect(r.code).toBe(0);
    expect(r.calls).toEqual([["agentSettingUpdate", { key: KEY, value: 200 }]]);
    expect(r.out).toContain(`Changed ${KEY} from 20 to 200`);
  });

  it("Given off and default, When sent, Then the route gets the words the registry understands", async () => {
    const off = await run(
      { key: "assistant.alerts.dailyTurns", previous: 150, value: null, changed: true },
      "assistant.alerts.dailyTurns",
      "off",
    );
    const back = await run({ key: KEY, previous: 200, value: 20, changed: true }, KEY, "default");

    expect(off.calls).toEqual([["agentSettingUpdate", { key: "assistant.alerts.dailyTurns", value: "off" }]]);
    expect(back.calls).toEqual([["agentSettingUpdate", { key: KEY, value: null }]]);
  });

  it("Given a switch key, When sent as true, on, yes, false or 0, Then the route gets 1 or 0", async () => {
    const key = "assistant.taintJudge.enabled";
    const sent: unknown[] = [];
    for (const word of ["true", "on", "YES", "false", "0"]) {
      const r = await run({ key, previous: 0, value: 1, changed: true }, key, word);
      sent.push(r.calls[0]);
    }

    expect(sent).toEqual([
      ["agentSettingUpdate", { key, value: 1 }],
      ["agentSettingUpdate", { key, value: 1 }],
      ["agentSettingUpdate", { key, value: 1 }],
      ["agentSettingUpdate", { key, value: 0 }],
      ["agentSettingUpdate", { key, value: 0 }],
    ]);
  });

  it("Given an unknown key, a value above the ceiling, a word that is not a number or off on a key that cannot be off, When run, Then it fails before calling the daemon", async () => {
    const cases: string[][] = [
      ["assistant.runner.allowBash", "1"],
      [KEY, "10001"],
      [KEY, "0"],
      [KEY, "many"],
      [KEY, "off"],
    ];

    for (const argv of cases) {
      const r = await run({}, ...argv);

      expect(r.code, argv.join(" ")).not.toBe(0);
      expect(r.calls, argv.join(" ")).toEqual([]);
    }
  });

  it("Given a value equal to the current one, When run, Then the answer says nothing changed", async () => {
    const r = await run({ key: KEY, previous: 20, value: 20, changed: false }, KEY, "20");

    expect(r.out).toContain("is already 20; nothing changed");
  });
});
