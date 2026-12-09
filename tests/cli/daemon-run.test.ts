import { describe, expect, it } from "vitest";
import { createDaemonControl } from "../../src/cli/runtime.js";
import { DaemonAlreadyRunningError } from "../../src/daemon/lock.js";

describe("wa daemon run", () => {
  it("Given another daemon holds the lock, When running, Then it returns (exit 0) and logs a clear line", async () => {
    const notices: string[] = [];
    const control = createDaemonControl("/tmp/wa-never-used", {
      runDaemon: async () => {
        throw new DaemonAlreadyRunningError("/state", 4242);
      },
      notice: (line) => notices.push(line),
    });

    await expect(control.run()).resolves.toBeUndefined();

    expect(notices[0]).toContain("already running");
    expect(notices[0]).toContain("4242");
  });

  it("Given any other startup failure, When running, Then the error still propagates", async () => {
    const control = createDaemonControl("/tmp/wa-never-used", {
      runDaemon: async () => {
        throw new Error("boom");
      },
      notice: () => undefined,
    });

    await expect(control.run()).rejects.toThrow("boom");
  });
});

describe("wa daemon run under launchd with a stray daemon ", () => {
  const DEAD_PID = 999_999; // above the maximum macOS pid: never alive

  it("Given this process is the launchd job and a confirmed stray daemon holds the lock, When running, Then it sends SIGTERM to the stray, waits and takes over", async () => {
    const signals: [number, string][] = [];
    let runs = 0;
    const control = createDaemonControl("/tmp/wa-never-used", {
      runDaemon: async () => {
        runs += 1;
        if (runs === 1) throw new DaemonAlreadyRunningError("/state", DEAD_PID);
      },
      launchdJobPid: async () => 77,
      selfPid: 77,
      commandOf: async () => "/opt/homebrew/bin/node /repo/dist/cli/main.js daemon run",
      kill: (pid, signal) => signals.push([pid, signal]),
      stopWaitMs: 200,
      notice: () => undefined,
    });
    await expect(control.run()).resolves.toBeUndefined();
    expect(signals).toEqual([[DEAD_PID, "SIGTERM"]]);
    expect(runs).toBe(2);
  });

  it("Given this process is the launchd job and the lock holder is not confirmed as a wa daemon, When running, Then nothing is signalled and it fails non-zero so launchd retries", async () => {
    const signals: number[] = [];
    const control = createDaemonControl("/tmp/wa-never-used", {
      runDaemon: async () => {
        throw new DaemonAlreadyRunningError("/state", DEAD_PID);
      },
      launchdJobPid: async () => 77,
      selfPid: 77,
      commandOf: async () => "vim notes.txt",
      kill: (pid) => signals.push(pid),
      notice: () => undefined,
    });
    await expect(control.run()).rejects.toThrow(/exiting non-zero so launchd retries/);
    expect(signals).toEqual([]);
  });

  it("Given this process is the launchd job and the stray does not stop, When running, Then it fails non-zero so launchd retries", async () => {
    const control = createDaemonControl("/tmp/wa-never-used", {
      runDaemon: async () => {
        throw new DaemonAlreadyRunningError("/state", process.pid);
      },
      launchdJobPid: async () => 77,
      selfPid: 77,
      commandOf: async () => "node /repo/dist/cli/main.js daemon run",
      kill: () => undefined,
      stopWaitMs: 150,
      notice: () => undefined,
    });
    await expect(control.run()).rejects.toThrow(/did not stop/);
  });

  it("Given this process is not the launchd job (manual or detached start), When another daemon holds the lock, Then it exits 0 without signalling anyone", async () => {
    const signals: number[] = [];
    const control = createDaemonControl("/tmp/wa-never-used", {
      runDaemon: async () => {
        throw new DaemonAlreadyRunningError("/state", DEAD_PID);
      },
      launchdJobPid: async () => 12345,
      selfPid: 77,
      commandOf: async () => "node /repo/dist/cli/main.js daemon run",
      kill: (pid) => signals.push(pid),
      notice: () => undefined,
    });
    await expect(control.run()).resolves.toBeUndefined();
    expect(signals).toEqual([]);
  });
});
