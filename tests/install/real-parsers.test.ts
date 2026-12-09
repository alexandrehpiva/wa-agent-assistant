import { describe, expect, it } from "vitest";
import {
  createClaudeCliPort,
  createLaunchctlPort,
  parseAuthStatus,
  parseLaunchctlPrint,
  parseMcpGet,
} from "../../src/install/real.js";

describe("output parsers", () => {
  it("Given launchctl print output then state and pid are read", () => {
    expect(parseLaunchctlPrint("gui/501/x = {\n\tstate = running\n\tpid = 4242\n}")).toEqual({
      loaded: true,
      state: "running",
      pid: 4242,
    });
  });

  it("Given claude mcp get output of user scope then it is parsed; other scopes yield null", () => {
    const text =
      "wa:\n  Scope: User config (available in all your projects)\n  Type: stdio\n  Command: /opt/homebrew/bin/node\n  Args: /pkg/dist/mcp/main.js\n  Environment:\n    WA_AGENT_HOME=/x\n";
    expect(parseMcpGet(text)).toEqual({
      command: "/opt/homebrew/bin/node",
      args: ["/pkg/dist/mcp/main.js"],
      env: { WA_AGENT_HOME: "/x" },
    });
    expect(parseMcpGet(text.replace("User config", "Project config"))).toBeNull();
    expect(parseMcpGet("garbage")).toBeNull();
  });

  it("Given auth status as JSON or text then loggedIn is derived", () => {
    expect(parseAuthStatus('{"loggedIn":true}').loggedIn).toBe(true);
    expect(parseAuthStatus("Not logged in").loggedIn).toBe(false);
    expect(parseAuthStatus("Logged in as someone").loggedIn).toBe(true);
  });
});

describe("real ports with an injected exec", () => {
  it("Given a recording exec then launchctl and claude invocations have the expected argv", async () => {
    const calls: string[][] = [];
    const exec = async (command: string, args: string[]) => {
      calls.push([command, ...args]);
      return { stdout: "", stderr: "" };
    };
    const launchctl = createLaunchctlPort(exec);
    await launchctl.bootstrap("gui/501", "/p.plist");
    await launchctl.bootout("gui/501", "l");
    await launchctl.kickstart("gui/501", "l", true);
    const claude = createClaudeCliPort("/bin/claude", exec);
    await claude.mcpAdd("wa", { command: "node", args: ["/m.js"], env: { WA_AGENT_HOME: "/h" } });
    await claude.mcpRemove("wa");
    expect(calls).toEqual([
      ["launchctl", "bootstrap", "gui/501", "/p.plist"],
      ["launchctl", "bootout", "gui/501/l"],
      ["launchctl", "kickstart", "-k", "gui/501/l"],
      [
        "/bin/claude",
        "mcp",
        "add",
        "--scope",
        "user",
        "wa",
        "--env",
        "WA_AGENT_HOME=/h",
        "--",
        "node",
        "/m.js",
      ],
      ["/bin/claude", "mcp", "remove", "wa", "--scope", "user"],
    ]);
  });

  it("Given launchctl print failing then the service is reported as not loaded", async () => {
    const launchctl = createLaunchctlPort(async () => {
      throw new Error("exit 113");
    });
    expect(await launchctl.print("gui/501", "l")).toEqual({ loaded: false });
  });
});
