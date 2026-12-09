import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDaemonControl } from "../../src/cli/runtime.js";
import { type DaemonHandle, startDaemon } from "../../src/daemon/main.js";
import { noopLogger } from "../../src/service/ports.js";
import { SqliteStore } from "../../src/store/sqlite-store.js";
import { FakeDriver } from "../helpers/fake-driver.js";
import { approvingPresence } from "../helpers/presence.js";

let home: string;
let daemon: DaemonHandle | undefined;
const children: ChildProcess[] = [];

afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
  for (const child of children.splice(0)) child.kill("SIGKILL");
  if (home) rmSync(home, { recursive: true, force: true });
});

function bystander(): ChildProcess {
  const child = spawn("sleep", ["30"], { stdio: "ignore" });
  children.push(child);
  return child;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("wa daemon stop safety", () => {
  it("given a pid file naming an unrelated live process and no daemon, when stopping, then that process is not signaled", async () => {
    home = mkdtempSync(join(tmpdir(), "wa-stop-"));
    const other = bystander();
    writeFileSync(join(home, "daemon.pid"), `${other.pid}\n`);
    const signals: [number, string][] = [];
    const control = createDaemonControl(home, { kill: (pid, signal) => void signals.push([pid, signal]) });

    const result = await control.stop();

    expect(result).toEqual({ wasRunning: false });
    expect(signals).toEqual([]);
    expect(alive(other.pid as number)).toBe(true);
  });

  it("given a healthy daemon whose pid matches the pid file, when stopping, then it is signaled with SIGTERM", async () => {
    home = mkdtempSync(join(tmpdir(), "wa-stop-"));
    daemon = await startDaemon({
      homeDir: home,
      driver: new FakeDriver(),
      store: new SqliteStore(":memory:"),
      logger: noopLogger,
      humanPresence: approvingPresence(),
      macDialog: true,
    });
    const signals: [number, string][] = [];
    const control = createDaemonControl(home, {
      kill: (pid, signal) => void signals.push([pid, signal]),
      stopWaitMs: 150,
    });

    const result = await control.stop();

    expect(result).toEqual({ wasRunning: true });
    expect(signals).toEqual([[process.pid, "SIGTERM"]]);
  });

  it("given a healthy daemon but a pid file naming another process, when stopping, then the other process is spared and the socket shutdown is requested", async () => {
    home = mkdtempSync(join(tmpdir(), "wa-stop-"));
    let shutdownRequests = 0;
    daemon = await startDaemon({
      homeDir: home,
      driver: new FakeDriver(),
      store: new SqliteStore(":memory:"),
      logger: noopLogger,
      humanPresence: approvingPresence(),
      macDialog: true,
      onShutdownRequest: () => {
        shutdownRequests += 1;
      },
    });
    const other = bystander();
    writeFileSync(join(home, "daemon.pid"), `${other.pid}\n`);
    const signals: [number, string][] = [];
    const control = createDaemonControl(home, {
      kill: (pid, signal) => void signals.push([pid, signal]),
      stopWaitMs: 150,
    });

    const result = await control.stop();

    expect(result).toEqual({ wasRunning: true });
    expect(signals).toEqual([]);
    expect(shutdownRequests).toBe(1);
    expect(alive(other.pid as number)).toBe(true);
  });

  it("given a live process that looks like the daemon but does not answer, when stopping, then it is signaled", async () => {
    home = mkdtempSync(join(tmpdir(), "wa-stop-"));
    const other = bystander();
    writeFileSync(join(home, "daemon.pid"), `${other.pid}\n`);
    const signals: [number, string][] = [];
    const control = createDaemonControl(home, {
      kill: (pid, signal) => void signals.push([pid, signal]),
      commandOf: async () => "/usr/bin/node /opt/wa/dist/cli/main.js daemon run",
      stopWaitMs: 150,
    });

    const result = await control.stop();

    expect(result).toEqual({ wasRunning: true });
    expect(signals).toEqual([[other.pid, "SIGTERM"]]);
  });
});
