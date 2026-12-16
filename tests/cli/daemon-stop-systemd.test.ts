import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDaemonControl } from "../../src/cli/runtime.js";
import { defaultManagedService } from "../../src/client/service-managed.js";
import { type SystemdProbePorts, stopSystemdJob } from "../../src/client/systemd-managed.js";
import { SYSTEMD_DEFAULT_UNIT, type SystemctlUnitState } from "../../src/core/systemd.js";

let home: string;
afterEach(() => {
  if (home) rmSync(home, { recursive: true, force: true });
});

function fakePorts(options: { unitFile: boolean; active: string | null }): {
  ports: SystemdProbePorts;
  stopped: string[];
} {
  const stopped: string[] = [];
  const state: SystemctlUnitState | null =
    options.active === null
      ? null
      : { loadState: "loaded", activeState: options.active, unitFileState: "enabled", mainPid: null };
  return {
    stopped,
    ports: {
      userUnitsDir: "/home/user/.config/systemd/user",
      fileExists: async () => options.unitFile,
      systemctl: {
        show: async () => state,
        start: async () => undefined,
        enableNow: async () => undefined,
        stop: async (unit) => void stopped.push(unit),
      },
    },
  };
}

describe("wa daemon stop through systemd", () => {
  it("given the unit present and a stale pid file after an automatic restart, when stopping, then systemd stops it and it reports stopped", async () => {
    home = mkdtempSync(join(tmpdir(), "wa-stopd-"));
    writeFileSync(join(home, "daemon.pid"), "999999\n");
    const { ports, stopped } = fakePorts({ unitFile: true, active: "activating" });
    const control = createDaemonControl(home, {
      managedStop: () => stopSystemdJob(SYSTEMD_DEFAULT_UNIT, ports),
      stopWaitMs: 150,
    });

    const result = await control.stop();

    expect(result).toEqual({ wasRunning: true });
    expect(stopped).toEqual([SYSTEMD_DEFAULT_UNIT]);
  });

  it("given no unit file, when stopping, then nothing goes through systemd and the old result stands", async () => {
    home = mkdtempSync(join(tmpdir(), "wa-stopd-"));
    const { ports, stopped } = fakePorts({ unitFile: false, active: "active" });
    const control = createDaemonControl(home, {
      managedStop: () => stopSystemdJob(SYSTEMD_DEFAULT_UNIT, ports),
      stopWaitMs: 150,
    });

    const result = await control.stop();

    expect(result).toEqual({ wasRunning: false });
    expect(stopped).toEqual([]);
  });

  it("given the unit present but inactive, when stopping, then systemctl stop is not called", async () => {
    const { ports, stopped } = fakePorts({ unitFile: true, active: "inactive" });

    const result = await stopSystemdJob(SYSTEMD_DEFAULT_UNIT, ports);

    expect(result).toBe("not_active");
    expect(stopped).toEqual([]);
  });

  it("given macOS, when asking the managed service to stop, then it does nothing (launchd keeps the signal path)", async () => {
    const service = defaultManagedService("macos", false);

    expect(await service.stop()).toBe("absent");
  });

  it("given the systemd platform, when asking the managed service to stop, then it uses the injected systemctl", async () => {
    const { ports, stopped } = fakePorts({ unitFile: true, active: "active" });
    const service = defaultManagedService("linux", false, { systemd: ports });

    expect(await service.stop()).toBe("stopped");
    expect(stopped).toEqual([SYSTEMD_DEFAULT_UNIT]);
  });
});
