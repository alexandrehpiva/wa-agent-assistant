/**
 * Memory of the terminal-less command requests the owner refused (a request that merely expired is not stored).
 * Keeps only the request fingerprint (hash of the action and the changes), when it happened and the reason, in
 * `gate-denied-requests.json` (0600), for 24 hours. Entries from the first version, without the reason, mixed
 * refusal and expiry and are therefore ignored. It stops a hijacked session from repeating the same request until
 * the owner types the code out of fatigue. An unreadable file counts as empty (the hourly cap still applies).
 */
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DeniedRequestMemory } from "../agent/human-gate/index.js";

export const DENIED_REQUEST_MEMORY_MS = 24 * 3_600_000;
const MAX_ENTRIES = 200;

export function deniedRequestsPath(stateDir: string): string {
  return join(stateDir, "gate-denied-requests.json");
}

interface Entry {
  fingerprint: string;
  at: number;
  reason: "denied";
}

async function readEntries(path: string): Promise<Entry[]> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is Entry =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as Entry).fingerprint === "string" &&
        typeof (item as Entry).at === "number" &&
        (item as Entry).reason === "denied",
    );
  } catch {
    return [];
  }
}

async function writeEntries(path: string, entries: readonly Entry[]): Promise<void> {
  const temp = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(entries)}\n`, { mode: 0o600 });
    await rename(temp, path);
  } catch {
    await rm(temp, { force: true });
  }
}

export function createDeniedRequestMemory(stateDir: string, now: () => number): DeniedRequestMemory {
  const path = deniedRequestsPath(stateDir);
  const fresh = (entries: readonly Entry[]): Entry[] =>
    entries.filter((entry) => now() - entry.at < DENIED_REQUEST_MEMORY_MS);
  return {
    async recentlyDenied(fingerprint) {
      return fresh(await readEntries(path)).some((entry) => entry.fingerprint === fingerprint);
    },
    async remember(fingerprint) {
      const kept = fresh(await readEntries(path)).filter((entry) => entry.fingerprint !== fingerprint);
      kept.push({ fingerprint, at: now(), reason: "denied" });
      await writeEntries(path, kept.slice(-MAX_ENTRIES));
    },
  };
}
