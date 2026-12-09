import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureDaemon } from "../../src/client/daemon-client.js";
import {
  isLaunchdManaged,
  type LaunchdProbePorts,
  launchdJobPid,
  launchdState,
  startLaunchdJob,
} from "../../src/client/launchd-managed.js";
import { resolveDaemonPaths } from "../../src/daemon/paths.js";

function ports(over: Partial<LaunchdProbePorts> = {}): LaunchdProbePorts & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    platform: "darwin",
    uid: 501,
    launchAgentsDir: "/agents",
    fileExists: async () => true,
    launchctl: async (args) => {
      calls.push([...args]);
      return 0;
    },
    calls,
    ...over,
  };
}

describe("launchd state", () => {
  it("Given the plist and a loaded label, When probing, Then it is loaded and managed", async () => {
    expect(await launchdState("com.x.daemon", ports())).toBe("loaded");
    expect(await isLaunchdManaged("com.x.daemon", ports())).toBe(true);
  });

  it("Given no plist, When probing, Then it is absent and launchctl is not even asked", async () => {
    const p = ports({ fileExists: async () => false });
    expect(await launchdState("com.x.daemon", p)).toBe("absent");
    expect(p.calls).toHaveLength(0);
  });

  it("Given a plist that is not loaded (bootout), When probing, Then it is not_loaded and still managed: the CLI never spawns a stray daemon", async () => {
    const p = ports({ launchctl: async () => 113 });
    expect(await launchdState("com.x.daemon", p)).toBe("not_loaded");
    expect(await isLaunchdManaged("com.x.daemon", p)).toBe(true);
  });

  it("Given another platform, When probing, Then it is absent", async () => {
    expect(await launchdState("com.x.daemon", ports({ platform: "linux" }))).toBe("absent");
  });

  it("Given the output of launchctl print, When reading the job pid, Then the pid line is parsed, and a job with no pid gives null", async () => {
    const out = "gui/501/com.x.daemon = {\n\tactive count = 1\n\tpid = 4242\n\tstate = running\n}";
    expect(await launchdJobPid("com.x.daemon", ports({ launchctlOutput: async () => out }))).toBe(4242);
    expect(
      await launchdJobPid("com.x.daemon", ports({ launchctlOutput: async () => "state = not running" })),
    ).toBeNull();
  });
});

describe("start the launchd job", () => {
  it("Given a loaded job, When starting, Then it kickstarts without -k (a running daemon is never killed)", async () => {
    const p = ports();
    expect(await startLaunchdJob({ label: "com.x.daemon", allowBootstrap: false }, p)).toBe("kicked");
    expect(p.calls).toContainEqual(["kickstart", "gui/501/com.x.daemon"]);
    expect(p.calls.flat()).not.toContain("-k");
  });

  it("Given an unloaded job and an ordinary command, When starting, Then nothing is loaded and the caller is told", async () => {
    const p = ports({
      launchctl: async (args) => {
        p.calls.push([...args]);
        return args[0] === "print" ? 113 : 0;
      },
    });
    expect(await startLaunchdJob({ label: "com.x.daemon", allowBootstrap: false }, p)).toBe("not_loaded");
    expect(p.calls.map((c) => c[0])).toEqual(["print"]);
  });

  it("Given an unloaded job and the explicit wa daemon start, When starting, Then the plist is bootstrapped", async () => {
    const p = ports({
      launchctl: async (args) => {
        p.calls.push([...args]);
        return args[0] === "print" ? 113 : 0;
      },
    });
    expect(await startLaunchdJob({ label: "com.x.daemon", allowBootstrap: true }, p)).toBe("bootstrapped");
    expect(p.calls).toContainEqual(["bootstrap", "gui/501", "/agents/com.x.daemon.plist"]);
  });
});

describe("ensureDaemon under launchd", () => {
  let home = "";
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it("Given the LaunchAgent is installed but unloaded, When a command ensures the daemon, Then it never spawns and says how to start it", async () => {
    home = mkdtempSync(join(tmpdir(), "wa-"));
    const marker = join(home, "spawned");
    await expect(
      ensureDaemon({
        homeDir: home,
        spawn: true,
        command: [process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(marker)}, "x")`],
        waitMs: 300,
        launchd: { state: async () => "not_loaded", start: async () => "not_loaded" },
      }),
    ).rejects.toThrow(/stopped on purpose.*wa daemon start/);
    await new Promise((r) => setTimeout(r, 200));
    expect(existsSync(marker)).toBe(false);
  });

  it("Given launchd manages a stopped daemon that does not come up, When ensuring, Then it asks launchd, never spawns and fails with a clear message", async () => {
    home = mkdtempSync(join(tmpdir(), "wa-"));
    const notices: string[] = [];
    const marker = join(home, "spawned");
    let started = 0;
    await expect(
      ensureDaemon({
        homeDir: home,
        spawn: true,
        command: [process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(marker)}, "x")`],
        waitMs: 300,
        launchd: {
          state: async () => "loaded",
          start: async () => {
            started += 1;
            return "kicked";
          },
        },
        onWaitingForLaunchd: (m) => notices.push(m),
      }),
    ).rejects.toThrow(/managed by launchd/);
    await new Promise((r) => setTimeout(r, 200));
    expect(existsSync(marker)).toBe(false);
    expect(started).toBe(1);
    expect(notices.join(" ")).toMatch(/kickstart/);
  });

  it("Given launchd brings the daemon up while waiting, When ensuring, Then it returns without spawning", async () => {
    home = mkdtempSync(join(tmpdir(), "wa-"));
    const paths = resolveDaemonPaths({ homeDir: home });
    const server = createServer((_req, res) => res.end("{}"));
    setTimeout(() => server.listen(paths.socketPath), 250);
    await ensureDaemon({
      homeDir: home,
      spawn: true,
      command: ["/nonexistent/binary-wa"],
      waitMs: 3000,
      launchd: { state: async () => "loaded", start: async () => "kicked" },
    });
    await new Promise((r) => server.close(r));
  });
});
