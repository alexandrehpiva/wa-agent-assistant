import { describe, expect, it } from "vitest";
import { buildProgram, runProgram } from "../../src/cli/program.js";
import { createInstallModule, installModule } from "../../src/install/module.js";
import { createHarness } from "../helpers/cli-harness.js";
import { makeFakeEnv } from "./fakes.js";

function setup() {
  const bundle = makeFakeEnv();
  const harness = createHarness({ interactive: false });
  const module = createInstallModule(async () => bundle.env);
  let out = "";
  const original = harness.deps.io.out;
  harness.deps.io.out = (text: string) => {
    out += text;
    original(text);
  };
  const output = () => out;
  const run = (...argv: string[]) => {
    const program = buildProgram(harness.deps, [module]);
    return runProgram(program, harness.deps, argv);
  };
  return { bundle, harness, run, output };
}

describe("installModule", () => {
  it("Given the descriptor then it has one CLI registrar and no routes or tools", () => {
    expect(installModule.name).toBe("install");
    expect(installModule.cliCommands).toHaveLength(1);
    expect(installModule.rpcRoutes).toEqual({});
    expect(installModule.mcpTools).toEqual([]);
  });

  it("Given install --dry-run then it prints the plan and changes nothing", async () => {
    const { bundle, run, output } = setup();
    const code = await run("install", "--dry-run");
    expect(code).toBe(0);
    expect(output()).toContain("Plan (dry run");
    expect(output()).toContain("launchctl bootstrap gui/501");
    expect(bundle.launchctl.calls).toEqual([]);
    expect(bundle.claude.calls).toEqual([]);
    expect(bundle.fs.writes).toEqual([]);
  });

  it("Given install then status then uninstall then the fakes see the expected effects", async () => {
    const { bundle, run } = setup();
    expect(await run("install")).toBe(0);
    expect(bundle.launchctl.loaded).toBe(true);
    expect(await run("install", "status")).toBe(0);
    expect(await run("uninstall")).toBe(0);
    expect(bundle.launchctl.loaded).toBe(false);
    expect(bundle.claude.registered).toBeNull();
  });
});
