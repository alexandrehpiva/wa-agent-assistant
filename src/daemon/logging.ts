/**
 * Daemon log in `<state>/daemon.log` (pino, 0600) with simple size-based rotation:
 * past the limit the file becomes `daemon.log.1` (a single backup).
 */
import { rename, stat } from "node:fs/promises";
import pino from "pino";
import { safeLoggerOptions } from "../core/log-redaction.js";
import { restrictFile } from "./paths.js";

const MAX_LOG_BYTES = 5 * 1024 * 1024;
const CHECK_INTERVAL_MS = 5 * 60 * 1000;

export interface DaemonLogger {
  logger: pino.Logger;
  close(): void;
}

async function rotateIfNeeded(logPath: string, maxBytes: number): Promise<boolean> {
  const info = await stat(logPath).catch(() => null);
  if (!info || info.size <= maxBytes) return false;
  await rename(logPath, `${logPath}.1`);
  return true;
}

export async function createDaemonLogger(
  logPath: string,
  options: { maxBytes?: number; level?: string } = {},
): Promise<DaemonLogger> {
  const maxBytes = options.maxBytes ?? MAX_LOG_BYTES;
  await rotateIfNeeded(logPath, maxBytes);
  const destination = pino.destination({ dest: logPath, sync: false, mkdir: true, mode: 0o600 });
  // Without waiting for the asynchronous open, `flushSync` at shutdown would throw "sonic boom is not ready yet".
  await new Promise<void>((resolve, reject) => {
    destination.once("ready", resolve);
    destination.once("error", reject);
  });
  await restrictFile(logPath);
  const logger = pino(
    { level: options.level ?? "info", base: { app: "wa-daemon" }, ...safeLoggerOptions() },
    destination,
  );
  const timer = setInterval(() => {
    rotateIfNeeded(logPath, maxBytes)
      .then(async (rotated) => {
        if (rotated) {
          destination.reopen();
          await restrictFile(logPath);
        }
      })
      .catch(() => undefined);
  }, CHECK_INTERVAL_MS);
  timer.unref();
  return {
    logger,
    close: () => {
      clearInterval(timer);
      destination.flushSync();
      destination.end();
    },
  };
}
