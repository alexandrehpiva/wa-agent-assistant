import { describe, expect, it } from "vitest";
import {
  defaultInstallOptions,
  installStatus,
  planInstall,
  runInstall,
  runUninstall,
} from "../../src/install/installer.js";
import { desiredPlist } from "../../src/install/plist.js";
import { makeFakeEnv } from "./fakes.js";

const opts = defaultInstallOptions();

describe("runInstall", () => {
  it("Given a clean machine when installing then writes the plist, bootstraps, kickstarts and registers the MCP", async () => {
    const { env, launchctl, claude, fs } = makeFakeEnv();
    const report = await runInstall(env, opts);
    const plist = desiredPlist(env, opts.label);
    expect(fs.files.get(plist.path)?.content).toBe(plist.content);
    expect(fs.files.get(plist.path)?.mode).toBe(0o644);
    expect(launchctl.calls).toEqual([
      `bootstrap gui/501 ${plist.path}`,
      "kickstart -k gui/501/com.wa-agent-assistant.daemon",
    ]);
    expect(claude.calls).toEqual(["add wa"]);
    expect(claude.registered).toEqual({
      command: "/opt/homebrew/bin/node",
      args: ["/pkg/dist/mcp/main.js"],
      env: {},
    });
    expect(report.mcp).toBe("added");
  });

  it("Given an installed identical plist when running install then there is no bootout nor rewrite", async () => {
    const { env, launchctl, claude, fs } = makeFakeEnv();
    await runInstall(env, opts);
    launchctl.calls.length = 0;
    claude.calls.length = 0;
    fs.writes.length = 0;
    const report = await runInstall(env, opts);
    expect(launchctl.calls).toEqual([]);
    expect(claude.calls).toEqual([]);
    expect(fs.writes.filter((p) => p.endsWith(".plist"))).toEqual([]);
    expect(report.plistChanged).toBe(false);
    expect(report.mcp).toBe("unchanged");
  });

  it("Given a changed binary path when running install then bootout then bootstrap", async () => {
    const first = makeFakeEnv();
    await runInstall(first.env, opts);
    first.launchctl.calls.length = 0;
    const moved = { ...first.env, nodePath: "/usr/local/bin/node" };
    const report = await runInstall(moved, opts);
    expect(first.launchctl.calls.map((c) => c.split(" ")[0])).toEqual(["bootout", "bootstrap", "kickstart"]);
    expect(report.plistChanged).toBe(true);
    expect(first.claude.calls).toEqual(["add wa", "remove wa", "add wa"]);
  });

  it("Given an identical plist that is not loaded when installing then it bootstraps without bootout", async () => {
    const { env, launchctl } = makeFakeEnv();
    await runInstall(env, opts);
    launchctl.loaded = false;
    launchctl.calls.length = 0;
    await runInstall(env, opts);
    expect(launchctl.calls.map((c) => c.split(" ")[0])).toEqual(["bootstrap", "kickstart"]);
  });

  it("Given the MCP already registered with the same command then claude mcp add is not called", async () => {
    const { env, claude } = makeFakeEnv();
    claude.registered = { command: "/opt/homebrew/bin/node", args: ["/pkg/dist/mcp/main.js"], env: {} };
    await runInstall(env, opts);
    expect(claude.calls).toEqual([]);
  });

  it("Given --no-mcp then the MCP is not touched", async () => {
    const { env, claude } = makeFakeEnv();
    const report = await runInstall(env, defaultInstallOptions({ registerMcp: false }));
    expect(claude.calls).toEqual([]);
    expect(report.mcp).toBe("skipped");
  });

  it("Given a custom home then the plist and the MCP carry WA_AGENT_HOME", async () => {
    const { env, claude, fs } = makeFakeEnv({ customHome: "/state/.wa-agent" });
    await runInstall(env, opts);
    expect(claude.registered?.env).toEqual({ WA_AGENT_HOME: "/state/.wa-agent" });
    expect(fs.files.get(desiredPlist(env, opts.label).path)?.content).toContain("WA_AGENT_HOME");
  });

  it("Given node older than 24 then it aborts before writing anything", async () => {
    const { env, fs, launchctl } = makeFakeEnv({ nodeVersion: "v22.0.0" });
    await expect(runInstall(env, opts)).rejects.toThrow(/Node 24/);
    expect(fs.files.size).toBe(0);
    expect(launchctl.calls).toEqual([]);
  });

  it("Given no build output then it asks for pnpm build", async () => {
    const { env } = makeFakeEnv({ entriesExist: async () => false });
    await expect(runInstall(env, opts)).rejects.toThrow(/pnpm build/);
  });

  it("Given no claude and --with-assistant then it aborts; without the flag it warns and skips the MCP", async () => {
    const { env } = makeFakeEnv({ claude: null, claudePath: null });
    await expect(runInstall(env, defaultInstallOptions({ withAssistant: true }))).rejects.toThrow(/claude/);
    const report = await runInstall(env, opts);
    expect(report.mcp).toBe("skipped");
    expect(report.warnings.join(" ")).toMatch(/not found/);
  });

  it("Given a logged out claude then it warns but installs", async () => {
    const { env, claude } = makeFakeEnv();
    claude.loggedIn = false;
    const report = await runInstall(env, opts);
    expect(report.warnings.join(" ")).toMatch(/not logged in/);
  });

  it("Given a claude below the minimum when --with-assistant then it aborts", async () => {
    const { env, claude } = makeFakeEnv();
    claude.versionText = "1.0.0";
    await expect(runInstall(env, defaultInstallOptions({ withAssistant: true }))).rejects.toThrow(/need >=/);
  });
});

describe("planInstall (dry run)", () => {
  it("Given the plan then it lists launchctl and claude commands without calling any port", () => {
    const { env, launchctl, claude, fs } = makeFakeEnv();
    const steps = planInstall(env, opts);
    const commands = steps.map((s) => s.command).filter(Boolean);
    expect(commands.some((c) => c?.startsWith("launchctl bootstrap gui/501"))).toBe(true);
    expect(commands.some((c) => c?.startsWith("claude mcp add --scope user wa"))).toBe(true);
    expect(launchctl.calls).toEqual([]);
    expect(claude.calls).toEqual([]);
    expect(fs.writes).toEqual([]);
  });
});

describe("runUninstall", () => {
  it("Given an installation when uninstalling then it boots out, removes the plist and the MCP, and is idempotent", async () => {
    const { env, launchctl, claude, fs } = makeFakeEnv();
    await runInstall(env, opts);
    const first = await runUninstall(env, { label: opts.label, purgeConfig: false, registerMcp: true });
    expect(first.actions.length).toBeGreaterThanOrEqual(3);
    expect(launchctl.loaded).toBe(false);
    expect(claude.registered).toBeNull();
    expect(fs.files.has(desiredPlist(env, opts.label).path)).toBe(false);
    expect(fs.files.has(env.configPath)).toBe(true);
    const second = await runUninstall(env, { label: opts.label, purgeConfig: false, registerMcp: true });
    expect(second.actions).toEqual(["nothing to uninstall"]);
  });

  it("Given --purge-config then config.json is removed", async () => {
    const { env, fs } = makeFakeEnv();
    await runInstall(env, opts);
    await runUninstall(env, { label: opts.label, purgeConfig: true, registerMcp: false });
    expect(fs.files.has(env.configPath)).toBe(false);
  });
});

describe("installStatus", () => {
  it("Given an installation then it reports plist, launchd, daemon, MCP and assistant", async () => {
    const { env } = makeFakeEnv();
    await runInstall(env, opts);
    const status = await installStatus(env, opts.label);
    expect(status).toMatchObject({
      plistPresent: true,
      plistUpToDate: true,
      launchd: { loaded: true, state: "running" },
      daemonHealthy: true,
      mcp: { registered: true, upToDate: true },
      assistantEnabled: false,
    });
  });
});
