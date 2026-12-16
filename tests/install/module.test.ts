import { describe, expect, it } from "vitest";
import { buildProgram, runProgram } from "../../src/cli/program.js";
import { createInstallModule, installModule } from "../../src/install/module.js";
import { createHarness } from "../helpers/cli-harness.js";
import { makeFakeEnv, makeFakeSystemdEnv } from "./fakes.js";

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

describe("install --language", () => {
  it("Given --language pt, When installing, Then config.json gets language pt-BR", async () => {
    const { bundle, run } = setup();

    expect(await run("install", "--language", "pt")).toBe(0);

    const config = JSON.parse(bundle.fs.files.get(bundle.env.configPath)?.content ?? "{}");
    expect(config).toEqual({ assistant: { enabled: false }, language: "pt-BR" });
  });

  it("Given no --language, When installing, Then config.json has no language key", async () => {
    const { bundle, run } = setup();

    expect(await run("install")).toBe(0);

    expect(JSON.parse(bundle.fs.files.get(bundle.env.configPath)?.content ?? "{}")).toEqual({
      assistant: { enabled: false },
    });
  });

  it("Given an existing config and --language en-US, When installing, Then the language is added and the other keys are kept", async () => {
    const { bundle, run } = setup();
    await bundle.fs.writeText(bundle.env.configPath, JSON.stringify({ policy: { mode: "readonly" } }), 0o600);

    expect(await run("install", "--language", "en-US")).toBe(0);

    expect(JSON.parse(bundle.fs.files.get(bundle.env.configPath)?.content ?? "{}")).toEqual({
      policy: { mode: "readonly" },
      language: "en-US",
    });
  });

  it("Given an unsupported --language, When installing, Then it fails before writing anything", async () => {
    const { bundle, run } = setup();

    expect(await run("install", "--language", "klingon")).toBe(2);

    expect(bundle.fs.writes).toEqual([]);
  });
});

describe("installModule on Linux (systemd)", () => {
  function setupLinux() {
    const bundle = makeFakeSystemdEnv();
    const harness = createHarness({ interactive: false });
    const module = createInstallModule(async () => bundle.env);
    let out = "";
    const original = harness.deps.io.out;
    harness.deps.io.out = (text: string) => {
      out += text;
      original(text);
    };
    const run = (...argv: string[]) => runProgram(buildProgram(harness.deps, [module]), harness.deps, argv);
    return { bundle, run, output: () => out };
  }

  it("Given install --dry-run on Linux, Then the plan shows systemctl commands and changes nothing", async () => {
    const { bundle, run, output } = setupLinux();
    expect(await run("install", "--dry-run")).toBe(0);
    expect(output()).toContain("systemctl --user enable --now wa-agent-assistant-daemon");
    expect(output()).not.toContain("launchctl");
    expect(bundle.systemctl.calls).toEqual([]);
    expect(bundle.fs.writes).toEqual([]);
  });

  it("Given install, status and uninstall on Linux, Then the unit is created, reported and removed", async () => {
    const { bundle, run, output } = setupLinux();
    expect(await run("install")).toBe(0);
    expect(bundle.systemctl.enabled).toBe(true);
    expect(await run("install", "status")).toBe(0);
    expect(output()).toContain("systemd unit: present, up to date");
    expect(output()).toContain("systemd: enabled (active), pid 4242");
    expect(await run("uninstall")).toBe(0);
    expect(bundle.systemctl.enabled).toBe(false);
    expect(bundle.launchctl.calls).toEqual([]);
  });
});
