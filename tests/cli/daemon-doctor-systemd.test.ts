import { describe, expect, it } from "vitest";
import { daemonSupervisionChecks, type SupervisionEnv } from "../../src/cli/daemon-doctor.js";

const T0 = Date.parse("2026-11-24T03:00:00Z");

function env(over: Partial<SupervisionEnv> = {}): SupervisionEnv {
  return {
    manager: "systemd",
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

describe("wa doctor, daemon supervisor under systemd", () => {
  it("Given the daemon is the unit's main pid and runs the current build, When checked, Then both lines are ok and name systemd", async () => {
    const checks = await daemonSupervisionChecks(env());
    expect(checks.map((c) => [c.name, c.status])).toEqual([
      ["Daemon supervisor", "ok"],
      ["Daemon build", "ok"],
    ]);
    expect(checks[0]?.detail).toBe("systemd (pid 100)");
  });

  it("Given a stray daemon answers while the unit runs another pid, When checked, Then it fails and says how to restart the unit", async () => {
    const [other] = await daemonSupervisionChecks(env({ jobPid: async () => 200 }));
    expect(other?.status).toBe("fail");
    expect(other?.detail).toContain("the systemd unit runs pid 200");
    expect(other?.detail).toContain("systemctl --user restart wa-agent-assistant-daemon");
    expect(other?.detail).not.toMatch(/launchd|launchctl/);
    const [off] = await daemonSupervisionChecks(
      env({ launchd: async () => "not_loaded", jobPid: async () => null }),
    );
    expect(off?.fix).toContain("systemctl --user enable --now wa-agent-assistant-daemon");
  });

  it("Given no unit, When checked, Then the supervisor line is informative and mentions no LaunchAgent", async () => {
    const [sup] = await daemonSupervisionChecks(env({ launchd: async () => "absent" }));
    expect(sup).toMatchObject({ status: "ok", detail: "no systemd unit; daemon pid 100" });
  });

  it("Given dist is newer than the running daemon, When checked, Then the build fix uses systemctl restart", async () => {
    const [, build] = await daemonSupervisionChecks(env({ fileMtime: async () => T0 + 3_600_000 }));
    expect(build?.status).toBe("warn");
    expect(build?.fix).toContain("systemctl --user restart wa-agent-assistant-daemon");
  });
});
