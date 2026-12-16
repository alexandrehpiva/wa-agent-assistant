import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureDaemon } from "../../src/client/daemon-client.js";
import { defaultManagedService, serviceManagerFor } from "../../src/client/service-managed.js";
import {
  isSystemdManaged,
  type SystemdProbePorts,
  startSystemdJob,
  systemdJobPid,
  systemdState,
} from "../../src/client/systemd-managed.js";
import { resolveDaemonPaths } from "../../src/daemon/paths.js";
import type { SystemctlUnitState } from "../../src/install/ports.js";

const UNIT = "wa-agent-assistant-daemon";

function ports(
  over: { exists?: boolean; state?: Partial<SystemctlUnitState> | null; failStart?: boolean } = {},
): SystemdProbePorts & { calls: string[] } {
  const calls: string[] = [];
  const state =
    over.state === null
      ? null
      : {
          loadState: "loaded",
          activeState: "active",
          unitFileState: "enabled",
          mainPid: 4242,
          ...over.state,
        };
  return {
    userUnitsDir: "/units",
    fileExists: async (path) => (over.exists ?? true) && path === `/units/${UNIT}.service`,
    systemctl: {
      show: async () => state,
      start: async (unit) => {
        calls.push(`start ${unit}`);
        if (over.failStart) throw new Error("boom");
      },
      enableNow: async (unit) => {
        calls.push(`enable --now ${unit}`);
        if (over.failStart) throw new Error("boom");
      },
    },
    calls,
  };
}

describe("systemd state", () => {
  it("Given the unit file and an enabled unit, When probing, Then it is loaded and managed", async () => {
    expect(await systemdState(UNIT, ports())).toBe("loaded");
    expect(await isSystemdManaged(UNIT, ports())).toBe(true);
  });

  it("Given no unit file, When probing, Then it is absent and not managed", async () => {
    expect(await systemdState(UNIT, ports({ exists: false }))).toBe("absent");
    expect(await isSystemdManaged(UNIT, ports({ exists: false }))).toBe(false);
  });

  it("Given a unit file that is disabled, When probing, Then it is not_loaded and still managed: the CLI never spawns a stray daemon", async () => {
    const p = ports({ state: { unitFileState: "disabled", activeState: "inactive" } });
    expect(await systemdState(UNIT, p)).toBe("not_loaded");
    expect(await isSystemdManaged(UNIT, p)).toBe(true);
  });

  it("Given a unit file but an unreachable user manager, When probing, Then it is not_loaded (managed), not absent", async () => {
    expect(await systemdState(UNIT, ports({ state: null }))).toBe("not_loaded");
  });

  it("Given an active unit, When reading the job pid, Then it is MainPID; inactive or unreachable gives null", async () => {
    expect(await systemdJobPid(UNIT, ports())).toBe(4242);
    expect(
      await systemdJobPid(UNIT, ports({ state: { activeState: "inactive", mainPid: null } })),
    ).toBeNull();
    expect(await systemdJobPid(UNIT, ports({ state: null }))).toBeNull();
  });
});

describe("start the systemd job", () => {
  it("Given an enabled unit, When starting, Then it runs systemctl start (never restart: a running daemon is kept)", async () => {
    const p = ports();
    expect(await startSystemdJob({ allowBootstrap: false }, p)).toBe("kicked");
    expect(p.calls).toEqual([`start ${UNIT}`]);
  });

  it("Given a disabled unit and an ordinary command, When starting, Then nothing is enabled and the caller is told", async () => {
    const p = ports({ state: { unitFileState: "disabled" } });
    expect(await startSystemdJob({ allowBootstrap: false }, p)).toBe("not_loaded");
    expect(p.calls).toEqual([]);
  });

  it("Given a disabled unit and the explicit wa daemon start, When starting, Then the unit is enabled --now", async () => {
    const p = ports({ state: { unitFileState: "disabled" } });
    expect(await startSystemdJob({ allowBootstrap: true }, p)).toBe("bootstrapped");
    expect(p.calls).toEqual([`enable --now ${UNIT}`]);
  });

  it("Given no unit, When starting, Then it is absent and systemctl is not asked", async () => {
    const p = ports({ exists: false });
    expect(await startSystemdJob({ allowBootstrap: true }, p)).toBe("absent");
    expect(p.calls).toEqual([]);
  });

  it("Given systemctl fails, When starting, Then the result is failed", async () => {
    expect(await startSystemdJob({ allowBootstrap: false }, ports({ failStart: true }))).toBe("failed");
  });
});

describe("service manager by platform", () => {
  it("Given each platform kind, When chosen, Then macOS and others keep launchd and Linux or WSL get systemd", () => {
    expect(serviceManagerFor("macos")).toBe("launchd");
    expect(serviceManagerFor("other")).toBe("launchd");
    expect(serviceManagerFor("linux")).toBe("systemd");
    expect(serviceManagerFor("wsl")).toBe("systemd");
    expect(defaultManagedService("wsl", false).manager).toBe("systemd");
    expect(defaultManagedService("macos", false).manager).toBe("launchd");
  });
});

describe("ensureDaemon under systemd", () => {
  let home = "";
  afterEach(() => rmSync(home, { recursive: true, force: true }));
  const spawnMarker = (dir: string) => [
    process.execPath,
    "-e",
    `require("fs").writeFileSync(${JSON.stringify(join(dir, "spawned"))}, "x")`,
  ];

  it("Given the unit is installed but disabled, When a command ensures the daemon, Then it never spawns and says how to start it", async () => {
    home = mkdtempSync(join(tmpdir(), "wa-"));
    await expect(
      ensureDaemon({
        homeDir: home,
        spawn: true,
        command: spawnMarker(home),
        waitMs: 300,
        launchd: { manager: "systemd", state: async () => "not_loaded", start: async () => "not_loaded" },
      }),
    ).rejects.toThrow(/stopped on purpose.*wa daemon start.*systemctl --user enable --now/);
    await new Promise((r) => setTimeout(r, 200));
    expect(existsSync(join(home, "spawned"))).toBe(false);
  });

  it("Given systemd manages a stopped daemon that does not come up, When ensuring, Then it asks systemd, never spawns and fails with the unit commands", async () => {
    home = mkdtempSync(join(tmpdir(), "wa-"));
    const notices: string[] = [];
    let started = 0;
    await expect(
      ensureDaemon({
        homeDir: home,
        spawn: true,
        command: spawnMarker(home),
        waitMs: 300,
        launchd: {
          manager: "systemd",
          state: async () => "loaded",
          start: async () => {
            started += 1;
            return "kicked";
          },
        },
        onWaitingForLaunchd: (m) => notices.push(m),
      }),
    ).rejects.toThrow(/managed by systemd.*systemctl --user restart/);
    await new Promise((r) => setTimeout(r, 200));
    expect(existsSync(join(home, "spawned"))).toBe(false);
    expect(started).toBe(1);
    expect(notices.join(" ")).toMatch(/systemctl --user start/);
  });

  it("Given systemctl cannot start the unit, When ensuring, Then it fails at once without waiting and without spawning", async () => {
    home = mkdtempSync(join(tmpdir(), "wa-"));
    const began = Date.now();
    await expect(
      ensureDaemon({
        homeDir: home,
        spawn: true,
        command: spawnMarker(home),
        waitMs: 5000,
        launchd: { manager: "systemd", state: async () => "loaded", start: async () => "failed" },
      }),
    ).rejects.toThrow(/Could not ask systemd/);
    expect(Date.now() - began).toBeLessThan(2000);
    expect(existsSync(join(home, "spawned"))).toBe(false);
  });

  it("Given systemd brings the daemon up while waiting, When ensuring, Then it returns without spawning", async () => {
    home = mkdtempSync(join(tmpdir(), "wa-"));
    const paths = resolveDaemonPaths({ homeDir: home });
    const server = createServer((_req, res) => res.end("{}"));
    setTimeout(() => server.listen(paths.socketPath), 250);
    await ensureDaemon({
      homeDir: home,
      spawn: true,
      command: ["/nonexistent/binary-wa"],
      waitMs: 3000,
      launchd: { manager: "systemd", state: async () => "loaded", start: async () => "kicked" },
    });
    await new Promise((r) => server.close(r));
  });

  it("Given no unit (absent), When ensuring, Then the daemon is started detached as before", async () => {
    home = mkdtempSync(join(tmpdir(), "wa-"));
    await expect(
      ensureDaemon({
        homeDir: home,
        spawn: true,
        command: spawnMarker(home),
        waitMs: 400,
        launchd: { manager: "systemd", state: async () => "absent", start: async () => "absent" },
      }),
    ).rejects.toThrow(/did not become ready/);
    expect(existsSync(join(home, "spawned"))).toBe(true);
  });
});
