import { describe, expect, it } from "vitest";
import { daemonSupervisionChecks, type SupervisionEnv } from "../../src/cli/daemon-doctor.js";

const T0 = Date.parse("2026-11-24T03:00:00Z");

function env(over: Partial<SupervisionEnv> = {}): SupervisionEnv {
  return {
    health: async () => ({
      pid: 100,
      startedAt: T0,
      buildFile: "/repo/dist/daemon/server.js",
      buildMtimeMs: T0,
    }),
    launchd: async () => "loaded",
    jobPid: async () => 100,
    label: "com.wa-agent-assistant.daemon",
    fileMtime: async () => T0,
    processStartMs: async () => T0,
    localBuildFile: "/repo/dist/daemon/server.js",
    clock: (ms) => new Date(ms).toISOString().slice(11, 16),
    ...over,
  };
}

describe("wa doctor, daemon supervisor and build", () => {
  it("Given the daemon is the launchd job and runs the current build, When checked, Then both lines are ok", async () => {
    const checks = await daemonSupervisionChecks(env());
    expect(checks.map((c) => [c.name, c.status])).toEqual([
      ["Daemon supervisor", "ok"],
      ["Daemon build", "ok"],
    ]);
  });

  it("Given a stray daemon answers the socket while the launchd job is another pid or not running, When checked, Then it fails and says how to recover", async () => {
    const [other] = await daemonSupervisionChecks(env({ jobPid: async () => 200 }));
    expect(other?.status).toBe("fail");
    expect(other?.detail).toContain("pid 100");
    expect(other?.detail).toContain("launchd job is pid 200");
    expect(other?.fix).toContain("kickstart -k");
    const [none] = await daemonSupervisionChecks(env({ jobPid: async () => null }));
    expect(none?.detail).toContain("not running");
    const [unloaded] = await daemonSupervisionChecks(
      env({ launchd: async () => "not_loaded", jobPid: async () => null }),
    );
    expect(unloaded?.fix).toContain("launchctl bootstrap");
  });

  it("Given dist was rebuilt after the daemon loaded its build, When checked, Then the build line warns with both times", async () => {
    const [, build] = await daemonSupervisionChecks(env({ fileMtime: async () => T0 + 3_600_000 }));
    expect(build?.status).toBe("warn");
    expect(build?.detail).toContain("daemon built 03:00");
    expect(build?.detail).toContain("dist built 04:00");
  });

  it("Given an older daemon that does not report its build, When dist is newer than the process start, Then it still warns from the start time", async () => {
    const [, build] = await daemonSupervisionChecks(
      env({ health: async () => ({ pid: 100 }), fileMtime: async () => T0 + 60_000 }),
    );
    expect(build?.status).toBe("warn");
    expect(build?.detail).toContain("daemon started 03:00");
  });

  it("Given no LaunchAgent, When checked, Then the supervisor line is informative", async () => {
    const [sup] = await daemonSupervisionChecks(env({ launchd: async () => "absent" }));
    expect(sup?.status).toBe("ok");
    expect(sup?.detail).toContain("no LaunchAgent");
  });
});
