/**
 * Guarantees a single daemon per state directory: pid file created exclusively, live-process and socket
 * checks, and cleanup of stale socket/pid files.
 */

import { randomBytes } from "node:crypto";
import { link, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { WaError } from "../core/types.js";
import type { DaemonPaths } from "./paths.js";

/** A live pid whose socket does not answer yet is only considered "starting up" within this window. */
const STARTUP_GRACE_MS = 15_000;

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** `GET /health` on the socket; true if it answered 200. */
export function probeHealth(socketPath: string, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const req = request({ socketPath, path: "/health", method: "GET", timeout: timeoutMs }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode === 200));
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(false));
    req.end();
  });
}

async function readPid(pidPath: string): Promise<{ pid: number; ageMs: number } | null> {
  try {
    const [text, info] = await Promise.all([readFile(pidPath, "utf8"), stat(pidPath)]);
    const pid = Number.parseInt(text.trim(), 10);
    return Number.isInteger(pid) && pid > 0 ? { pid, ageMs: Date.now() - info.mtimeMs } : null;
  } catch {
    return null;
  }
}

/** Another daemon already holds the pid/lock of this state directory (`daemon run` exits 0 so launchd does not loop). */
export class DaemonAlreadyRunningError extends WaError {
  constructor(stateDir: string, pid: number) {
    super(
      "INVALID_INPUT",
      `Another wa daemon is already running for ${stateDir} (pid ${pid}). Stop it first with "wa daemon stop".`,
      { pid },
    );
    this.name = "DaemonAlreadyRunningError";
  }
}

export interface DaemonLock {
  release(): Promise<void>;
}

/** How long to wait for another process's recovery lock before treating it as abandoned. */
const RECOVERY_LOCK_STALE_MS = 10_000;
const RECOVERY_RETRY_MS = 15;
const RECOVERY_MAX_ATTEMPTS = 400;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Creates the pid file atomically and already with its content: writes a temporary file and publishes it with
 * `link` (fails with EEXIST if the pid file already exists). A reader never sees the file empty, which would
 * make a second daemon treat it as stale.
 */
async function tryCreatePidFile(pidPath: string): Promise<boolean> {
  const temp = `${pidPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(temp, `${process.pid}\n`, { flag: "wx", mode: 0o600 });
  try {
    await link(temp, pidPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    await rm(temp, { force: true });
  }
}

/**
 * Serializes stale-pid recovery across processes with a directory (`mkdir` is atomic).
 * The loser waits; a lock abandoned for more than `RECOVERY_LOCK_STALE_MS` is removed.
 */
async function withRecoveryLock<T>(pidPath: string, fn: () => Promise<T>): Promise<T> {
  const lockDir = `${pidPath}.recover`;
  for (let attempt = 0; attempt < RECOVERY_MAX_ATTEMPTS; attempt += 1) {
    try {
      await mkdir(lockDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const info = await stat(lockDir).catch(() => null);
      if (info && Date.now() - info.mtimeMs > RECOVERY_LOCK_STALE_MS)
        await rm(lockDir, { recursive: true, force: true });
      else await sleep(RECOVERY_RETRY_MS);
      continue;
    }
    try {
      return await fn();
    } finally {
      await rm(lockDir, { recursive: true, force: true });
    }
  }
  throw new WaError("INTERNAL", `Could not take the daemon recovery lock at ${lockDir}.`);
}

/** Acquires the lock or throws `INVALID_INPUT` saying which daemon is already running. Removes a stale socket. */
export async function acquireDaemonLock(paths: DaemonPaths): Promise<DaemonLock> {
  const acquired = async (): Promise<DaemonLock> => {
    await rm(paths.socketPath, { force: true });
    return {
      release: async () => {
        await rm(paths.socketPath, { force: true });
        const current = await readPid(paths.pidPath);
        if (current?.pid === process.pid) await rm(paths.pidPath, { force: true });
      },
    };
  };
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (await tryCreatePidFile(paths.pidPath)) return acquired();
    // Recovery under lock: reread the state, remove only what is still stale and try to create again.
    const recovered = await withRecoveryLock(paths.pidPath, async () => {
      const existing = await readPid(paths.pidPath);
      if (existing && isProcessAlive(existing.pid)) {
        const healthy = await probeHealth(paths.socketPath);
        if (healthy || existing.ageMs < STARTUP_GRACE_MS) {
          throw new DaemonAlreadyRunningError(paths.stateDir, existing.pid);
        }
      }
      await rm(paths.pidPath, { force: true });
      return tryCreatePidFile(paths.pidPath);
    });
    if (recovered) return acquired();
  }
  throw new WaError("INTERNAL", `Could not acquire the daemon lock at ${paths.pidPath}.`);
}
