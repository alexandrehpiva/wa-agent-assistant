import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { composeArguments } from "../../src/cli/compose-command.js";
import { renderPlist } from "../../src/cli/plist.js";
import { loadState } from "../../src/config/index.js";
import { buildCliHarness, type CliHarness } from "../helpers/server-cli.js";

const harnesses: CliHarness[] = [];

function harness(...args: Parameters<typeof buildCliHarness>): CliHarness {
  const created = buildCliHarness(...args);
  harnesses.push(created);
  return created;
}

afterEach(() => {
  for (const created of harnesses.splice(0)) rmSync(created.homeDir, { recursive: true, force: true });
});

describe("setup", () => {
  it("Given a clean machine, When setup runs, Then the state exists and the next steps are printed without secrets", async () => {
    const cli = harness();

    await cli.run("setup");

    const state = loadState(cli.deps.environment);
    const printed = cli.out.join("\n");
    expect(printed).toContain("wa-panel db up");
    expect(printed).toContain(cli.stateDir);
    expect(printed).not.toContain(state.ownerToken);
    expect(printed).not.toContain(state.agentToken);
    expect(statSync(state.paths.ownerToken).mode & 0o777).toBe(0o600);
  });

  it("Given a ready state, When setup runs again, Then the tokens stay the same", async () => {
    const cli = harness();
    await cli.run("setup");
    const first = loadState(cli.deps.environment);

    await cli.run("setup");

    expect(loadState(cli.deps.environment)).toEqual(first);
  });
});

describe("db", () => {
  it("Given a ready state, When db up runs, Then docker compose starts the panel project and waits", async () => {
    const cli = harness();
    await cli.run("setup");

    await cli.run("db", "up");

    expect(cli.calls).toHaveLength(1);
    expect(cli.calls[0]).toMatchObject({
      command: "docker",
      args: ["compose", "-p", "wa-agent-panel", "-f", "/opt/panel/compose.yaml", "up", "-d", "--wait"],
    });
    expect(cli.calls[0]?.env.WA_PANEL_HOME).toBe(cli.stateDir);
    expect(cli.calls[0]?.env.WA_PANEL_MONGO_PORT).toBe("27027");
  });

  it("Given a ready state, When db down runs, Then the volume is not removed", async () => {
    const cli = harness();
    await cli.run("setup");

    await cli.run("db", "down");

    expect(cli.calls[0]?.args).toEqual([
      "compose",
      "-p",
      "wa-agent-panel",
      "-f",
      "/opt/panel/compose.yaml",
      "down",
    ]);
    expect(cli.calls[0]?.args).not.toContain("-v");
    expect(cli.calls[0]?.args).not.toContain("--volumes");
  });

  it("Given a ready state, When db status runs, Then docker compose ps is called", async () => {
    const cli = harness();
    await cli.run("setup");

    await cli.run("db", "status");

    expect(cli.calls[0]?.args.slice(-1)).toEqual(["ps"]);
  });

  it("Given docker fails, When db up runs, Then the command fails with the exit code", async () => {
    const cli = harness({}, { "docker compose": 1 });
    await cli.run("setup");

    await expect(cli.run("db", "up")).rejects.toThrow(/Could not start MongoDB.*code 1/);
  });

  it("Given no setup, When db up runs, Then it asks for setup and calls nothing", async () => {
    const cli = harness();

    await expect(cli.run("db", "up")).rejects.toThrow(/wa-panel setup/);
    expect(cli.calls).toEqual([]);
  });

  it("Given a compose file, When the arguments are built, Then the panel project and file come first", () => {
    expect(composeArguments("/x/compose.yaml", "ps")).toEqual([
      "compose",
      "-p",
      "wa-agent-panel",
      "-f",
      "/x/compose.yaml",
      "ps",
    ]);
  });
});

describe("open and status", () => {
  it("Given a ready state, When open runs on macOS, Then the system opener gets the sign-in URL and the token is not printed", async () => {
    const cli = harness();
    await cli.run("setup");
    const state = loadState(cli.deps.environment);

    await cli.run("open");

    expect(cli.calls[0]?.command).toBe("open");
    expect(cli.calls[0]?.args).toEqual([`http://127.0.0.1:4310/auth?token=${state.ownerToken}`]);
    expect(cli.out.join("\n")).not.toContain(state.ownerToken);
  });

  it("Given Linux, When open runs, Then xdg-open is used", async () => {
    const cli = harness({ platform: "linux" });
    await cli.run("setup");

    await cli.run("open");

    expect(cli.calls[0]?.command).toBe("xdg-open");
  });

  it("Given --print, When open runs, Then the URL is printed and nothing is opened", async () => {
    const cli = harness();
    await cli.run("setup");
    const state = loadState(cli.deps.environment);
    cli.out.length = 0;

    await cli.run("open", "--print");

    expect(cli.out).toEqual([`http://127.0.0.1:4310/auth?token=${state.ownerToken}`]);
    expect(cli.calls).toEqual([]);
  });

  it("Given a running panel, When status runs, Then the health JSON is printed", async () => {
    const urls: string[] = [];
    const cli = harness({
      fetchText: async (url) => {
        urls.push(url);
        return JSON.stringify({ ok: true, version: "1.0.0" });
      },
    });
    await cli.run("setup");
    cli.out.length = 0;

    await cli.run("status");

    expect(urls).toEqual(["http://127.0.0.1:4310/api/health"]);
    expect(JSON.parse(cli.out.join("\n"))).toEqual({ ok: true, version: "1.0.0" });
  });

  it("Given nothing listening, When status runs, Then it says the panel is not running", async () => {
    const cli = harness({
      fetchText: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    await cli.run("setup");

    await expect(cli.run("status")).rejects.toThrow(/not running at http:\/\/127\.0\.0\.1:4310/);
  });
});

describe("serve", () => {
  it("Given a ready state, When serve runs, Then the server is started with that state", async () => {
    const cli = harness();
    await cli.run("setup");

    await cli.run("serve");

    expect(cli.served).toEqual([cli.stateDir]);
  });
});

describe("service", () => {
  const plistOf = (cli: CliHarness): string =>
    join(cli.homeDir, "Library", "LaunchAgents", "com.wa-agent-assistant.panel.plist");

  it("Given a ready state, When service install runs, Then the plist is written and launchctl loads it", async () => {
    const cli = harness();
    await cli.run("setup");

    await cli.run("service", "install");

    const plist = readFileSync(plistOf(cli), "utf8");
    expect(plist).toContain("<string>com.wa-agent-assistant.panel</string>");
    expect(plist).toContain("<string>/usr/local/bin/node</string>");
    expect(plist).toContain("<string>/opt/panel/dist/cli/main.js</string>");
    expect(plist).toContain("<string>serve</string>");
    expect(plist).toContain(`<string>${join(cli.stateDir, "logs", "panel.out.log")}</string>`);
    expect(plist).toContain("<key>RunAtLoad</key>");
    expect(plist).toContain("<key>KeepAlive</key>");
    expect(plist).toContain(`<key>WA_PANEL_HOME</key>\n    <string>${cli.stateDir}</string>`);
    const state = loadState(cli.deps.environment);
    expect(plist).not.toContain(state.ownerToken);
    expect(plist).not.toContain(state.agentToken);
    expect(cli.calls.map((call) => [call.command, ...call.args])).toEqual([
      ["launchctl", "bootout", "gui/501/com.wa-agent-assistant.panel"],
      ["launchctl", "bootstrap", "gui/501", plistOf(cli)],
    ]);
    expect(existsSync(join(cli.stateDir, "logs"))).toBe(true);
  });

  it("Given an installed service, When uninstall runs, Then it is unloaded and the plist removed", async () => {
    const cli = harness();
    await cli.run("setup");
    await cli.run("service", "install");
    cli.calls.length = 0;

    await cli.run("service", "uninstall");

    expect(cli.calls.map((call) => [call.command, ...call.args])).toEqual([
      ["launchctl", "bootout", "gui/501/com.wa-agent-assistant.panel"],
    ]);
    expect(existsSync(plistOf(cli))).toBe(false);
    expect(existsSync(cli.stateDir)).toBe(true);
  });

  it("Given a service that is not loaded, When status runs, Then it says so", async () => {
    const cli = harness({}, { "launchctl print": 113 });

    await cli.run("service", "status");

    expect(cli.calls[0]?.args).toEqual(["print", "gui/501/com.wa-agent-assistant.panel"]);
    expect(cli.out).toEqual(["The service is not loaded."]);
  });

  it("Given Windows, When service install runs, Then it is refused and points to WSL2", async () => {
    const cli = harness({ platform: "win32" });
    await cli.run("setup");

    await expect(cli.run("service", "install")).rejects.toThrow(/use WSL2/);
    expect(cli.calls).toEqual([]);
  });

  it("Given the CLI is run from source, When service install runs, Then it asks for a build", async () => {
    const cli = harness({ entryScript: "/opt/panel/src/cli/main.ts" });
    await cli.run("setup");

    await expect(cli.run("service", "install")).rejects.toThrow(/pnpm build/);
  });

  it("Given values with XML characters, When the plist is rendered, Then they are escaped", () => {
    const plist = renderPlist({
      label: "x",
      programArguments: ["a&b", "<c>"],
      workingDirectory: "/w",
      stdoutPath: "/o",
      stderrPath: "/e",
      environment: { K: '"v"' },
    });

    expect(plist).toContain("<string>a&amp;b</string>");
    expect(plist).toContain("<string>&lt;c&gt;</string>");
    expect(plist).toContain("<string>&quot;v&quot;</string>");
  });
});

describe("remote and one-time link", () => {
  const REMOTE = "panel.example.ts.net:10000";

  it("Given a new setup, When remote status runs, Then there is no remote address", async () => {
    const cli = harness();
    await cli.run("setup");
    cli.out.length = 0;

    await cli.run("remote", "status");

    expect(cli.out).toEqual(["Remote addresses: none", "Tailnet owner logins: none"]);
  });

  it("Given a ready state, When remote set then off run, Then the config follows and the rest is kept", async () => {
    const cli = harness();
    await cli.run("setup");
    const before = loadState(cli.deps.environment);

    await cli.run("remote", "set", "--host", REMOTE);
    const during = loadState(cli.deps.environment);
    await cli.run("remote", "off");

    expect(during.config).toEqual({ ...before.config, remoteHosts: [REMOTE] });
    expect(loadState(cli.deps.environment)).toEqual(before);
  });

  it("Given owner logins, When remote set runs with and without them, Then they are kept or replaced, and off clears all", async () => {
    const cli = harness();
    await cli.run("setup");

    await cli.run("remote", "set", "--host", REMOTE, "--owner-login", "ana@example.com");
    await cli.run("remote", "set", "--host", REMOTE);
    const kept = loadState(cli.deps.environment).config;
    await cli.run("remote", "set", "--host", REMOTE, "--owner-login", "bruno@example.com");
    const replaced = loadState(cli.deps.environment).config;
    await cli.run("remote", "off");
    const off = loadState(cli.deps.environment).config;

    expect(kept.tailnetOwnerLogins).toEqual(["ana@example.com"]);
    expect(replaced.tailnetOwnerLogins).toEqual(["bruno@example.com"]);
    expect([off.remoteHosts, off.tailnetOwnerLogins]).toEqual([[], []]);
  });

  it.each(["*@example.com", "Ana@example.com", "ana", "ana@example.com/x"])(
    "Given the invalid login %s, When remote set runs, Then it fails and nothing changes",
    async (login) => {
      const cli = harness();
      await cli.run("setup");
      const before = readFileSync(loadState(cli.deps.environment).paths.config, "utf8");

      await expect(cli.run("remote", "set", "--host", REMOTE, "--owner-login", login)).rejects.toThrow();

      expect(readFileSync(loadState(cli.deps.environment).paths.config, "utf8")).toBe(before);
    },
  );

  it.each([
    "*.example.ts.net",
    "https://panel.example.ts.net",
    "panel.example.ts.net/x",
    "panel.example.ts.net:0",
    "panel.example.ts.net:70000",
    "Panel.Example.ts.net",
    "localhost",
  ])(
    "Given the invalid address %s, When remote set runs, Then it fails and nothing changes",
    async (host) => {
      const cli = harness();
      await cli.run("setup");
      const before = readFileSync(loadState(cli.deps.environment).paths.config, "utf8");

      await expect(cli.run("remote", "set", "--host", host)).rejects.toThrow();

      expect(readFileSync(loadState(cli.deps.environment).paths.config, "utf8")).toBe(before);
    },
  );

  it("Given a remote address, When open --print --once runs, Then an https one-time link without the owner token", async () => {
    const cli = harness();
    await cli.run("setup");
    await cli.run("remote", "set", "--host", REMOTE);
    const state = loadState(cli.deps.environment);
    cli.out.length = 0;

    await cli.run("open", "--print", "--once");
    await cli.run("open", "--print", "--once");

    expect(cli.out).toHaveLength(2);
    expect(cli.out[0]).toMatch(/^https:\/\/panel\.example\.ts\.net:10000\/auth\?once=[\w-]+\.\d+\.[\w-]+$/);
    expect(cli.out[0]).not.toBe(cli.out[1]);
    expect(cli.out.join("\n")).not.toContain(state.ownerToken);
    expect(cli.calls).toEqual([]);
  });

  it("Given no remote address, When open --print --once runs, Then it fails without printing", async () => {
    const cli = harness();
    await cli.run("setup");
    cli.out.length = 0;

    await expect(cli.run("open", "--print", "--once")).rejects.toThrow(/remote set/);

    expect(cli.out).toEqual([]);
  });

  it("Given --once without --print, When open runs, Then it fails and nothing is opened", async () => {
    const cli = harness();
    await cli.run("setup");

    await expect(cli.run("open", "--once")).rejects.toThrow(/--print/);

    expect(cli.calls).toEqual([]);
  });
});
