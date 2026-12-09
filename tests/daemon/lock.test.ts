import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { acquireDaemonLock, type DaemonLock } from "../../src/daemon/lock.js";
import { resolveDaemonPaths } from "../../src/daemon/paths.js";

let dir: string;
const held: DaemonLock[] = [];

afterEach(async () => {
  for (const lock of held.splice(0)) await lock.release();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function newPaths() {
  dir = mkdtempSync(join(tmpdir(), "wa-lock-"));
  return resolveDaemonPaths({ homeDir: dir });
}

/** Pid of a process that has already exited: certainly dead. */
function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", "0"]);
  return child.pid;
}

describe("daemon lock", () => {
  it("given no pid file, when acquiring, then the pid file holds this pid and release removes it", async () => {
    const paths = newPaths();
    const lock = await acquireDaemonLock(paths);
    expect(readFileSync(paths.pidPath, "utf8").trim()).toBe(String(process.pid));
    await lock.release();
    expect(existsSync(paths.pidPath)).toBe(false);
  });

  it("given a stale pid file and eight concurrent starts, when all recover the lock, then exactly one wins and the others are refused", async () => {
    const paths = newPaths();
    writeFileSync(paths.pidPath, `${deadPid()}\n`);
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => acquireDaemonLock(paths)));
    const winners = results.filter((r) => r.status === "fulfilled");
    for (const r of winners) held.push((r as PromiseFulfilledResult<DaemonLock>).value);
    expect(winners).toHaveLength(1);
    for (const r of results) {
      if (r.status === "rejected") expect(String(r.reason)).toMatch(/already running/);
    }
    expect(readFileSync(paths.pidPath, "utf8").trim()).toBe(String(process.pid));
  });

  it("given repeated rounds of concurrent recovery, when racing, then a winner's pid file is never removed by a loser", async () => {
    for (let round = 0; round < 15; round += 1) {
      const paths = newPaths();
      writeFileSync(paths.pidPath, `${deadPid()}\n`);
      const results = await Promise.allSettled(Array.from({ length: 6 }, () => acquireDaemonLock(paths)));
      const winners = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
      expect(winners).toHaveLength(1);
      expect(existsSync(paths.pidPath)).toBe(true);
      await winners[0]?.release();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("given a live pid inside the startup grace window, when acquiring, then it is refused", async () => {
    const paths = newPaths();
    writeFileSync(paths.pidPath, `${process.pid}\n`);
    await expect(acquireDaemonLock(paths)).rejects.toThrow(/already running/);
  });
});
