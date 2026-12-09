/**
 * WhatsApp Web version for the handshake. An outdated version makes the server close the connection with 405 in a
 * loop (a real incident lasted 3 h because every source failed and the driver fell back to the bundled version,
 * which the server rejects).
 *
 * Order: online sources (WhatsApp page, then Baileys) -> last known-good stored version -> bundled.
 * The bundled version only wins when nothing is stored or the stored one is older than it: a newer stored version
 * is never replaced by the bundled one. Everything is injectable (sources, clock, file) so it tests without network.
 */
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { WAVersion } from "baileys";

/** Cap on each online source; the request is truly aborted (`AbortSignal.timeout`). */
export const VERSION_FETCH_TIMEOUT_MS = 5_000;
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const MAJOR = 2;
const MINOR = 3000;

export enum VersionSourceName {
  WhatsAppWeb = "web.whatsapp.com",
  Baileys = "baileys",
  LastGood = "last-good",
  Bundled = "bundled",
}

export interface VersionFetchResult {
  version: WAVersion;
  isLatest: boolean;
  /** Baileys does not throw: it returns the reason here. */
  error?: unknown;
}

export interface VersionSource {
  name: VersionSourceName;
  fetch: (signal: AbortSignal) => Promise<VersionFetchResult>;
}

export interface VersionLogger {
  info: (obj: object, msg: string) => void;
  warn: (obj: object, msg: string) => void;
}

export interface ResolvedVersion {
  version: WAVersion;
  source: VersionSourceName;
}

/** Only `2.3000.x` with a non-negative integer. */
export function isWellFormedVersion(value: unknown): value is WAVersion {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    value[0] === MAJOR &&
    value[1] === MINOR &&
    Number.isInteger(value[2]) &&
    value[2] >= 0
  );
}

/** Format 2.3000.x with x >= the bundled version's (numeric check). */
export function isAcceptableVersion(value: unknown, bundled: WAVersion): value is WAVersion {
  return isWellFormedVersion(value) && value[2] >= bundled[2];
}

/** Compares by the last number (the first two parts are fixed). */
function isOlder(a: WAVersion, b: WAVersion): boolean {
  return a[2] < b[2];
}

interface StoredVersion {
  version: WAVersion;
  savedAt: string;
}

/** Reads the last known-good version; a missing, corrupt or badly formatted file becomes `undefined`. */
export async function readLastGoodVersion(path: string): Promise<WAVersion | undefined> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as Partial<StoredVersion>;
    return isWellFormedVersion(parsed.version) ? parsed.version : undefined;
  } catch {
    return undefined;
  }
}

/** Stores the version that opened the connection (0600). Does not replace a newer stored version with an older one. */
export async function writeLastGoodVersion(
  path: string,
  version: WAVersion,
  now: () => Date = () => new Date(),
): Promise<boolean> {
  if (!isWellFormedVersion(version)) return false;
  const existing = await readLastGoodVersion(path);
  if (existing && isOlder(version, existing)) return false;
  await mkdir(dirname(path), { recursive: true, mode: DIR_MODE });
  const tmp = `${path}.tmp`;
  const body: StoredVersion = { version, savedAt: now().toISOString() };
  await writeFile(tmp, `${JSON.stringify(body)}\n`, { mode: FILE_MODE });
  await chmod(tmp, FILE_MODE);
  await rename(tmp, path);
  return true;
}

/** Failure reason without sensitive data: only the HTTP code, error type or a fixed marker. */
export function describeFailure(error: unknown): string {
  if (error && typeof error === "object") {
    const output = (error as { output?: { statusCode?: unknown } }).output;
    if (typeof output?.statusCode === "number") return `http ${output.statusCode}`;
    const name = (error as { name?: unknown }).name;
    if (name === "TimeoutError" || name === "AbortError") return "timeout";
    if (typeof name === "string") return `error ${name}`;
  }
  return "error";
}

/** Default online sources. The signal reaches Baileys' `fetch` where it forwards it. */
export function defaultVersionSources(
  fetchWeb: (init?: RequestInit) => Promise<VersionFetchResult>,
  fetchBaileys: (init?: RequestInit) => Promise<VersionFetchResult>,
): VersionSource[] {
  return [
    { name: VersionSourceName.WhatsAppWeb, fetch: (signal) => fetchWeb({ signal }) },
    { name: VersionSourceName.Baileys, fetch: (signal) => fetchBaileys({ signal }) },
  ];
}

export interface ResolveVersionOptions {
  sources: readonly VersionSource[];
  bundled: WAVersion;
  /** Path of the last known-good version file; absent = no stored-version step. */
  lastGoodPath?: string;
  timeoutMs?: number;
  log: VersionLogger;
}

/** Race against the cap: a source that ignores the signal does not hold up the connection either. */
function runSource(source: VersionSource, timeoutMs: number): Promise<VersionFetchResult> {
  const signal = AbortSignal.timeout(timeoutMs);
  return new Promise<VersionFetchResult>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("timeout"));
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    source.fetch(signal).then(
      (result) => {
        signal.removeEventListener("abort", onAbort);
        resolve(result);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export async function resolveWaVersion(options: ResolveVersionOptions): Promise<ResolvedVersion> {
  const { sources, bundled, log } = options;
  const timeoutMs = options.timeoutMs ?? VERSION_FETCH_TIMEOUT_MS;
  for (const source of sources) {
    let reason: string;
    try {
      const result = await runSource(source, timeoutMs);
      if (result.isLatest && isAcceptableVersion(result.version, bundled)) {
        log.info(
          { source: source.name, version: [...result.version] },
          "latest WhatsApp Web version fetched",
        );
        return { version: result.version, source: source.name };
      }
      reason = result.isLatest ? "invalid version" : describeFailure(result.error);
    } catch (error) {
      reason = describeFailure(error);
    }
    log.warn({ source: source.name, reason }, "WhatsApp Web version source failed");
  }
  const lastGood = options.lastGoodPath ? await readLastGoodVersion(options.lastGoodPath) : undefined;
  if (lastGood && !isOlder(lastGood, bundled)) {
    log.warn({ version: [...lastGood] }, "all version sources failed; using the last good version");
    return { version: lastGood, source: VersionSourceName.LastGood };
  }
  log.warn(
    { version: [...bundled] },
    "all version sources failed and no usable saved version; using the bundled one",
  );
  return { version: bundled, source: VersionSourceName.Bundled };
}
