import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { renderUnit } from "../../src/cli/systemd-unit.js";
import { isWindowsMountPath } from "../../src/cli/windows-mount.js";
import { loadState, readEnvironment, systemdUserDir } from "../../src/config/index.js";
import { buildCliHarness, type CliHarness, type RunnerCall } from "../helpers/server-cli.js";

const harnesses: CliHarness[] = [];
const UNIT_NAME = "wa-panel.service";

/** Programs that "exist": a call to any other one rejects like a spawn of a missing program. */
interface FakeMachine {
  installed?: string[];
  exitCodes?: Record<string, number>;
}

function machine(overrides: Parameters<typeof buildCliHarness>[0], fake: FakeMachine = {}) {
  const calls: RunnerCall[] = [];
  const cli = buildCliHarness({
    ...overrides,
    runner: async (command, args, env) => {
      calls.push({ command, args, env });
      if (fake.installed !== undefined && !fake.installed.includes(command)) {
        throw Object.assign(new Error(`spawn ${command} ENOENT`), { code: "ENOENT" });
      }
      return fake.exitCodes?.[[command, ...args].join(" ")] ?? fake.exitCodes?.[command] ?? 0;
    },
  });
  harnesses.push(cli);
  return { cli, calls, words: () => calls.map((call) => [call.command, ...call.args].join(" ")) };
}

const WSL = { platform: "linux" as const };
function asWsl(cli: CliHarness): void {
  Object.assign(cli.deps.environment, { wsl: true });
}

afterEach(() => {
  for (const created of harnesses.splice(0)) rmSync(created.homeDir, { recursive: true, force: true });
});

describe("environment", () => {
  it("Given WSL variables, When the environment is read, Then wsl is true; otherwise false", () => {
    expect(readEnvironment({ WSL_DISTRO_NAME: "Ubuntu" }).wsl).toBe(true);
    expect(readEnvironment({ WSL_INTEROP: "/run/WSL/1_interop" }).wsl).toBe(true);
    expect(readEnvironment({}).wsl).toBe(false);
  });

  it("Given XDG_CONFIG_HOME, When the unit directory is computed, Then it is used; relative or empty values are ignored", () => {
    const base = { homeDir: "/home/alice", panelHome: null, agentSocket: null, path: null };
    expect(systemdUserDir({ ...base, xdgConfigHome: "/home/alice/cfg" })).toBe(
      "/home/alice/cfg/systemd/user",
    );
    expect(systemdUserDir({ ...base, xdgConfigHome: null })).toBe("/home/alice/.config/systemd/user");
    expect(readEnvironment({ XDG_CONFIG_HOME: "relative" }).xdgConfigHome).toBeNull();
  });
});

describe("open in WSL", () => {
  it("Given wslview, When open runs, Then it gets the one-time link and the owner token stays out of argv", async () => {
    const { cli, calls } = machine(WSL, { installed: ["wslview", "explorer.exe", "xdg-open"] });
    asWsl(cli);
    await cli.run("setup");
    const state = loadState(cli.deps.environment);

    await cli.run("open");

    expect(calls.map((call) => call.command)).toEqual(["wslview"]);
    const url = calls[0]?.args[0] ?? "";
    expect(url.startsWith("http://127.0.0.1:4310/auth?once=")).toBe(true);
    expect(url).not.toContain(state.ownerToken);
    expect(cli.out.join("\n")).not.toContain("once=");
  });

  it("Given no wslview, When open runs, Then explorer.exe is used and its exit code 1 counts as opened", async () => {
    const { cli, calls } = machine(WSL, {
      installed: ["explorer.exe"],
      exitCodes: { "explorer.exe": 1 },
    });
    asWsl(cli);
    await cli.run("setup");

    await cli.run("open");

    expect(calls.map((call) => call.command)).toEqual(["wslview", "explorer.exe"]);
    expect(cli.out.at(-1)).toContain("Opened http://127.0.0.1:4310");
  });

  it("Given only xdg-open, When open runs, Then it is the fallback", async () => {
    const { cli, calls } = machine(WSL, { installed: ["xdg-open"] });
    asWsl(cli);
    await cli.run("setup");

    await cli.run("open");

    expect(calls.map((call) => call.command)).toEqual(["wslview", "explorer.exe", "xdg-open"]);
  });

  it("Given no opener, When open runs, Then it fails and suggests --print", async () => {
    const { cli } = machine(WSL, { installed: [] });
    asWsl(cli);
    await cli.run("setup");

    await expect(cli.run("open")).rejects.toThrow(/wa-panel open --print/);
  });

  it("Given WSL, When open --print runs, Then the owner URL is printed and nothing is opened", async () => {
    const { cli, calls } = machine(WSL);
    asWsl(cli);
    await cli.run("setup");
    const state = loadState(cli.deps.environment);
    cli.out.length = 0;

    await cli.run("open", "--print");

    expect(cli.out).toEqual([`http://127.0.0.1:4310/auth?token=${state.ownerToken}`]);
    expect(calls).toEqual([]);
  });

  it("Given plain Linux, When open runs, Then only xdg-open is tried with the owner URL, as before", async () => {
    const { cli, calls } = machine(WSL);
    await cli.run("setup");
    const state = loadState(cli.deps.environment);

    await cli.run("open");

    expect(calls.map((call) => [call.command, call.args])).toEqual([
      ["xdg-open", [`http://127.0.0.1:4310/auth?token=${state.ownerToken}`]],
    ]);
  });
});

describe("remote restart hint", () => {
  it("Given macOS, When remote off runs, Then the launchctl hint is unchanged", async () => {
    const { cli } = machine({});
    await cli.run("setup");

    await cli.run("remote", "off");

    expect(cli.out.at(-1)).toBe(
      "Restart the panel to apply: launchctl kickstart -k gui/501/com.wa-agent-assistant.panel",
    );
  });

  it("Given Linux without the unit, When remote off runs, Then it says to restart wa-panel serve", async () => {
    const { cli } = machine(WSL);
    await cli.run("setup");

    await cli.run("remote", "off");

    expect(cli.out.at(-1)).toBe("Restart the panel to apply: stop wa-panel serve and start it again");
  });

  it("Given Linux with the unit installed, When remote off runs, Then it says systemctl --user restart", async () => {
    const { cli } = machine(WSL);
    await cli.run("setup");
    const dir = systemdUserDir(cli.deps.environment);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, UNIT_NAME), "");

    await cli.run("remote", "off");

    expect(cli.out.at(-1)).toBe("Restart the panel to apply: systemctl --user restart wa-panel");
  });
});

describe("renderUnit", () => {
  const base = {
    description: "panel",
    execStart: ["/usr/bin/node", "/opt/my panel/dist/cli/main.js", "serve"],
    workingDirectory: "/home/alice/.wa-agent-panel",
    stdoutPath: "/home/alice/.wa-agent-panel/logs/panel.out.log",
    stderrPath: "/home/alice/.wa-agent-panel/logs/panel.err.log",
    environment: { WA_PANEL_HOME: "/home/alice/.wa-agent-panel", PATH: "/usr/bin:/home/alice/my bin" },
    restartSeconds: 5,
  };

  it("Given a path with a space, When rendered, Then ExecStart quotes that word only", () => {
    const unit = renderUnit(base);

    expect(unit).toContain('ExecStart=/usr/bin/node "/opt/my panel/dist/cli/main.js" serve\n');
  });

  it("Given quotes, backslashes, percent and dollar, When rendered, Then they are escaped for systemd", () => {
    const unit = renderUnit({ ...base, execStart: ["/bin/x", 'a"b\\c%d$e'] });

    expect(unit).toContain('ExecStart=/bin/x "a\\"b\\\\c%%d$$e"');
  });

  it("Given PATH and the state home, When rendered, Then each is one quoted assignment", () => {
    const unit = renderUnit(base);

    expect(unit).toContain('Environment="WA_PANEL_HOME=/home/alice/.wa-agent-panel"');
    expect(unit).toContain('Environment="PATH=/usr/bin:/home/alice/my bin"');
  });

  it("Given the input, When rendered, Then it restarts, logs to files and starts at login", () => {
    const unit = renderUnit(base);

    expect(unit).toContain("WorkingDirectory=/home/alice/.wa-agent-panel\n");
    expect(unit).toContain("Restart=always\nRestartSec=5\n");
    expect(unit).toContain("StandardOutput=append:/home/alice/.wa-agent-panel/logs/panel.out.log");
    expect(unit).toContain("StandardError=append:/home/alice/.wa-agent-panel/logs/panel.err.log");
    expect(unit).toContain("[Install]\nWantedBy=default.target");
  });

  it("Given a line break in a value, When rendered, Then it is refused", () => {
    expect(() => renderUnit({ ...base, workingDirectory: "/a\nExecStart=/bin/evil" })).toThrow();
  });
});

describe("service on Linux", () => {
  const unitOf = (cli: CliHarness): string => join(systemdUserDir(cli.deps.environment), UNIT_NAME);

  it("Given systemd, When install runs, Then the unit is written and enabled with the user manager", async () => {
    const { cli, words } = machine(WSL);
    await cli.run("setup");

    await cli.run("service", "install");

    const unit = readFileSync(unitOf(cli), "utf8");
    expect(unit).toContain("ExecStart=/usr/local/bin/node /opt/panel/dist/cli/main.js serve");
    expect(unit).toContain(`Environment="WA_PANEL_HOME=${cli.stateDir}"`);
    expect(unit).toContain('Environment="PATH=/usr/local/bin:/usr/bin"');
    const state = loadState(cli.deps.environment);
    expect(unit).not.toContain(state.ownerToken);
    expect(unit).not.toContain(state.agentToken);
    expect(words()).toEqual([
      "systemctl --user show-environment",
      "systemctl --user daemon-reload",
      `systemctl --user enable --now ${UNIT_NAME}`,
    ]);
    expect(existsSync(join(cli.stateDir, "logs"))).toBe(true);
  });

  it("Given XDG_CONFIG_HOME, When install runs, Then the unit goes there", async () => {
    const { cli } = machine(WSL);
    const xdg = join(cli.homeDir, "cfg");
    Object.assign(cli.deps.environment, { xdgConfigHome: xdg });
    await cli.run("setup");

    await cli.run("service", "install");

    expect(existsSync(join(xdg, "systemd", "user", UNIT_NAME))).toBe(true);
  });

  it("Given a changed unit already installed, When install runs again, Then the service is restarted", async () => {
    const { cli, words } = machine(WSL);
    await cli.run("setup");
    await cli.run("service", "install");
    writeFileSync(unitOf(cli), "[Service]\nOld=1\n");
    const before = words().length;

    await cli.run("service", "install");

    expect(words().slice(before).at(-1)).toBe(`systemctl --user restart ${UNIT_NAME}`);
  });

  it("Given no systemd, When install runs, Then it fails with the WSL2 steps and writes nothing", async () => {
    const { cli, words } = machine(WSL, { exitCodes: { "systemctl --user show-environment": 1 } });
    await cli.run("setup");

    await expect(cli.run("service", "install")).rejects.toThrow(/wsl --shutdown[\s\S]*systemd=true/);
    expect(words()).toEqual(["systemctl --user show-environment"]);
    expect(existsSync(unitOf(cli))).toBe(false);
  });

  it("Given no systemctl program, When install runs, Then the same steps are shown", async () => {
    const { cli } = machine(WSL, { installed: [] });
    await cli.run("setup");

    await expect(cli.run("service", "install")).rejects.toThrow(/loginctl enable-linger/);
  });

  it("Given the CLI is run from source, When install runs on Linux, Then it asks for a build", async () => {
    const { cli, calls } = machine({ ...WSL, entryScript: "/opt/panel/src/cli/main.ts" });
    await cli.run("setup");

    await expect(cli.run("service", "install")).rejects.toThrow(/pnpm build/);
    expect(calls).toEqual([]);
  });

  it("Given an installed unit, When uninstall runs, Then it is disabled and removed and the state is kept", async () => {
    const { cli, words } = machine(WSL);
    await cli.run("setup");
    await cli.run("service", "install");
    const before = words().length;

    await cli.run("service", "uninstall");

    expect(words().slice(before)).toEqual([
      `systemctl --user disable --now ${UNIT_NAME}`,
      "systemctl --user daemon-reload",
    ]);
    expect(existsSync(unitOf(cli))).toBe(false);
    expect(existsSync(cli.stateDir)).toBe(true);
    expect(cli.out.at(-1)).toBe("Service removed. The state directory and the database were kept.");
  });

  it("Given an active unit, When status runs, Then it says so; given an inactive one, that it is not active", async () => {
    const active = machine(WSL);
    await active.cli.run("service", "status");
    const inactive = machine(WSL, { exitCodes: { [`systemctl --user is-active ${UNIT_NAME}`]: 3 } });
    await inactive.cli.run("service", "status");

    expect(active.cli.out[0]).toContain("The service is active");
    expect(active.words()).toEqual([`systemctl --user is-active ${UNIT_NAME}`]);
    expect(inactive.cli.out).toEqual(["The service is not active."]);
  });

  it("Given Windows, When any service command runs, Then it fails clearly without a stack", async () => {
    const { cli, calls } = machine({ platform: "win32" });

    for (const command of ["install", "uninstall", "status"]) {
      await expect(cli.run("service", command)).rejects.toThrow(/On Windows, use WSL2/);
    }
    expect(calls).toEqual([]);
  });
});

describe("macOS service is unchanged", () => {
  it("Given macOS, When install runs, Then only launchctl is called and no unit is written", async () => {
    const { cli, words } = machine({});
    await cli.run("setup");

    await cli.run("service", "install");

    expect(words().map((line) => line.split(" ")[0])).toEqual(["launchctl", "launchctl"]);
    expect(existsSync(join(systemdUserDir(cli.deps.environment), UNIT_NAME))).toBe(false);
  });
});

describe("Windows drive warning", () => {
  it.each([
    ["/mnt/c", true],
    ["/mnt/c/Users/alice/panel", true],
    ["/mnt/d/x", true],
    ["/mnt/wsl/x", false],
    ["/mnt/c2/x", false],
    ["/mnt", false],
    ["/home/alice/.wa-agent-panel", false],
    ["/mnt/c/../../home/alice", false],
  ])("Given %s, When checked, Then isWindowsMountPath is %s", (path, expected) => {
    expect(isWindowsMountPath(path)).toBe(expected);
  });

  it("Given WSL and the state on a Windows drive, When setup runs, Then it warns but still creates the state", async () => {
    const { cli } = machine(WSL);
    asWsl(cli);
    cli.deps.environment.panelHome = "/mnt/c/wa-panel-test-state";
    // the real mount does not exist here: the state goes to a temporary directory through a symlink-free override
    const state = join(cli.homeDir, "mnt-c");
    cli.deps.environment.panelHome = state;
    cli.deps.environment.agentSocket = "/mnt/c/daemon.sock";

    await cli.run("setup");

    expect(cli.err.join("\n")).toMatch(/daemon socket \/mnt\/c\/daemon\.sock is on a Windows drive/);
    expect(existsSync(state)).toBe(true);
  });

  it("Given a state outside the Windows drives, When setup runs in WSL, Then nothing is warned", async () => {
    const { cli } = machine(WSL);
    asWsl(cli);

    await cli.run("setup");

    expect(cli.err).toEqual([]);
  });

  it("Given a socket under /mnt on plain Linux, When setup runs, Then nothing is warned", async () => {
    const { cli } = machine(WSL);
    cli.deps.environment.agentSocket = "/mnt/c/daemon.sock";

    await cli.run("setup");

    expect(cli.err).toEqual([]);
  });
});
