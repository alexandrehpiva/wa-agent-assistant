/**
 * Detector of a session that is open in another client: tri-state `live`, `unknown`, `not_live`. The detector
 * only WARNS: it never forks and never refuses on its own (the `whenLive` policy and the hand-off protocol live
 * in the delegation manager).
 *
 * The `session-owner` and `bridge-session` markers in the transcript are NEVER replaced when the client exits
 * (measured: after `/exit` the tail stays the same), so they cannot tell that a session was released. A release
 * marker does not exist and the detector does not use them.
 *
 * Rule (Claude Code 2.1.325 behavior, internal and version-specific):
 * - `live` if some file of the registry `<claudeDir>/sessions/<pid>.json` has a `sessionId` equal to the target,
 *   the pid is alive and `procStart` matches the process start time (a reused pid does not count); the daemon's
 *   own children are left out;
 * - otherwise `live` if the transcript mtime is recent (weak positive);
 * - otherwise `unknown` if an interactive client with the same cwd and ANOTHER session id is alive (the same
 *   process can host tabs the registry does not list);
 * - otherwise `not_live`;
 * - registry missing, unreadable or in an unexpected format => `unknown`.
 * [unverified] whether closing a VS Code tab removes the registry entry (a false `live` would be safe), and whether
 * a process that hosts several tabs can produce a false `not_live`.
 */
import { execFile } from "node:child_process";
import { open, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

export const LIVENESS_STATES = ["live", "unknown", "not_live"] as const;
export type LivenessState = (typeof LIVENESS_STATES)[number];

/** Why the detector reached its result (enumerators only, never content). */
export const LIVENESS_REASONS = [
  "registry_holder",
  "registry_none",
  "registry_unavailable",
  "same_cwd_other_session",
  "recent_write",
] as const;
export type LivenessReason = (typeof LIVENESS_REASONS)[number];

/** Result of querying the registry of live clients. */
export type RegistryVerdict = "holder" | "same_cwd_other_session" | "none" | "unavailable";

export interface LivenessTarget {
  sessionId: string;
  path: string;
  /** Possible working directories of the session (recorded and resolved). */
  cwds: readonly string[];
}

/** Port of the signals. The real implementation is `createRegistryLivenessSignals`; tests use fakes. */
export interface LivenessSignals {
  registry(target: LivenessTarget): Promise<RegistryVerdict>;
  activity(sessionPath: string): Promise<{ mtimeMs: number; sizeBytes: number } | null>;
}

export interface LivenessResult {
  state: LivenessState;
  reasons: LivenessReason[];
}

export interface LivenessDetector {
  check(target: LivenessTarget): Promise<LivenessResult>;
}

export interface LivenessDetectorOptions {
  signals: LivenessSignals;
  now: () => number;
  /** Recent-write window that counts as a weak positive (`assistant.sessions.activeWindowSec`). */
  activeWindowMs: number;
}

/** A probe failure never throws: it becomes `unknown`. */
export function createLivenessDetector(opts: LivenessDetectorOptions): LivenessDetector {
  return {
    async check(target) {
      const reasons: LivenessReason[] = [];
      const [registry, activity] = await Promise.all([
        opts.signals.registry(target).catch((): RegistryVerdict => "unavailable"),
        opts.signals.activity(target.path).catch(() => null),
      ]);
      if (registry === "holder") {
        reasons.push("registry_holder");
        return { state: "live", reasons };
      }
      if (activity && opts.now() - activity.mtimeMs < opts.activeWindowMs) {
        reasons.push("recent_write");
        return { state: "live", reasons };
      }
      if (registry === "same_cwd_other_session") {
        reasons.push("same_cwd_other_session");
        return { state: "unknown", reasons };
      }
      if (registry === "none") {
        reasons.push("registry_none");
        return { state: "not_live", reasons };
      }
      reasons.push("registry_unavailable");
      return { state: "unknown", reasons };
    },
  };
}

// ---- default signals ---------------------------------------------------------------

const TAIL_BYTES = 256 * 1024;

/** Type names of the last transcript entries, in order; never returns content. */
export async function readTailEntryTypes(file: string, tailBytes = TAIL_BYTES): Promise<string[]> {
  const handle = await open(file, "r");
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - tailBytes);
    const length = size - start;
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, start);
    const lines = buffer.toString("utf8").split("\n");
    if (start > 0) lines.shift(); // first line possibly cut
    const types: string[] = [];
    for (const line of lines) {
      if (line.trim() === "") continue;
      try {
        const parsed = JSON.parse(line) as { type?: unknown };
        if (typeof parsed.type === "string") types.push(parsed.type.slice(0, 64));
      } catch {
        // partial line (write in progress) or garbage: ignore
      }
    }
    return types;
  } finally {
    await handle.close();
  }
}

const execFileAsync = promisify(execFile);

/** `entrypoint` of clients with a screen (values observed in 2.1.325; `sdk-cli` and the like are not interactive). */
export const INTERACTIVE_ENTRYPOINTS: readonly string[] = ["claude-vscode", "claude-desktop", "cli"];

/** Tolerance between the registry `procStart` and the start time read from the system. */
const PROC_START_TOLERANCE_MS = 2000;

export interface RegistrySignalsOptions {
  /** Registry directory (`<claudeDir>/sessions`). */
  sessionsDir: string;
  /** Pids the daemon itself launched (and the daemon's own): they never count as the owner's client. */
  excludePids?: () => Iterable<number>;
  pidAlive?: (pid: number) => boolean;
  /** Process start time in ms since the epoch, or `null` if it cannot be read. */
  processStartMs?: (pid: number) => Promise<number | null>;
  /** Pid of the daemon itself (excluded). */
  selfPid?: number;
}

function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** `ps -o lstart=` (local time, e.g. "Sun Nov 22 05:00:00 2026"); `null` on failure. */
async function psStartMs(pid: number): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync("ps", ["-o", "lstart=", "-p", String(pid)]);
    const ms = Date.parse(stdout.trim());
    return Number.isNaN(ms) ? null : ms;
  } catch {
    return null;
  }
}

/** The registry `procStart` is UTC text; without a time zone marker it is read as UTC. A read failure = `null`. */
export function parseProcStart(text: unknown): number | null {
  if (typeof text === "number" && Number.isFinite(text)) return text;
  if (typeof text !== "string" || text.trim() === "") return null;
  const trimmed = text.trim();
  const hasZone = /(?:Z|GMT|UTC|[+-]\d{2}:?\d{2})$/i.test(trimmed);
  const ms = Date.parse(hasZone ? trimmed : `${trimmed} UTC`);
  return Number.isNaN(ms) ? null : ms;
}

interface RegistryEntry {
  sessionId: string;
  pid: number;
  cwd: string | null;
  entrypoint: string | null;
  procStart: unknown;
}

function readEntry(raw: unknown): RegistryEntry | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.sessionId !== "string" || typeof r.pid !== "number" || !Number.isInteger(r.pid)) return null;
  return {
    sessionId: r.sessionId,
    pid: r.pid,
    cwd: typeof r.cwd === "string" ? r.cwd : null,
    entrypoint: typeof r.entrypoint === "string" ? r.entrypoint : null,
    procStart: r.procStart,
  };
}

const trimSlash = (p: string): string => p.replace(/\/+$/, "");

export function createRegistryLivenessSignals(opts: RegistrySignalsOptions): LivenessSignals {
  const alive = opts.pidAlive ?? defaultPidAlive;
  const startOf = opts.processStartMs ?? psStartMs;
  const selfPid = opts.selfPid ?? process.pid;
  return {
    async registry(target) {
      let names: string[];
      try {
        names = (await readdir(opts.sessionsDir)).filter((n) => n.endsWith(".json"));
      } catch {
        return "unavailable";
      }
      const excluded = new Set<number>([selfPid, ...(opts.excludePids?.() ?? [])]);
      const cwds = new Set(target.cwds.map(trimSlash));
      let valid = 0;
      let otherInteractive = false;
      for (const name of names) {
        let entry: RegistryEntry | null;
        try {
          entry = readEntry(JSON.parse(await readFile(path.join(opts.sessionsDir, name), "utf8")));
        } catch {
          entry = null;
        }
        if (!entry) continue;
        valid += 1;
        if (excluded.has(entry.pid) || !alive(entry.pid)) continue;
        // Reused pid: the live process started at a different time than the recorded one.
        const recorded = parseProcStart(entry.procStart);
        if (recorded !== null) {
          const actual = await startOf(entry.pid).catch(() => null);
          if (actual !== null && Math.abs(actual - recorded) > PROC_START_TOLERANCE_MS) continue;
        }
        if (entry.sessionId === target.sessionId) return "holder";
        if (
          entry.entrypoint !== null &&
          INTERACTIVE_ENTRYPOINTS.includes(entry.entrypoint) &&
          entry.cwd !== null &&
          cwds.has(trimSlash(entry.cwd))
        ) {
          otherInteractive = true;
        }
      }
      // There are files but none in the expected format: the format changed or the directory is not the registry.
      if (names.length > 0 && valid === 0) return "unavailable";
      return otherInteractive ? "same_cwd_other_session" : "none";
    },
    async activity(sessionPath) {
      try {
        const info = await stat(sessionPath);
        return { mtimeMs: Math.floor(info.mtimeMs), sizeBytes: info.size };
      } catch {
        return null;
      }
    },
  };
}

/**
 * Activity of a session: `idle` (open and stopped), `busy` (open and working), `closed` (not open in any client:
 * the registry has valid entries of other live processes, none of this session) or `unknown`.
 */
export type SessionActivity = "idle" | "busy" | "closed" | "unknown";

/**
 * Activity of an open session, read from the registry `<claudeDir>/sessions/<pid>.json` (fields `sessionId`, `pid`,
 * `status`; checked in the extension and app builds of Claude Code: `status` is `idle` or `busy`). With no live
 * entry for this session but a readable registry in the expected format, the session is `closed`. A missing,
 * empty or malformed directory: `unknown` (the daemon claims nothing). A live entry with an unknown `status`
 * counts as `busy` (the session is open; the bell stays in its queue).
 */
export async function readSessionActivity(
  sessionsDir: string,
  sessionId: string,
  pidAlive: (pid: number) => boolean = defaultPidAlive,
): Promise<SessionActivity> {
  let names: string[];
  try {
    names = (await readdir(sessionsDir)).filter((n) => n.endsWith(".json"));
  } catch {
    return "unknown";
  }
  let validEntries = 0;
  for (const name of names) {
    try {
      const raw = JSON.parse(await readFile(path.join(sessionsDir, name), "utf8")) as Record<string, unknown>;
      if (typeof raw.sessionId !== "string" || typeof raw.pid !== "number") continue;
      validEntries += 1;
      if (raw.sessionId.toLowerCase() !== sessionId.toLowerCase()) continue;
      if (!pidAlive(raw.pid)) continue;
      const status = typeof raw.status === "string" ? raw.status.toLowerCase() : "";
      if (status === "idle" || status === "waiting") return "idle";
      if (status === "busy" || status === "running" || status === "working") return "busy";
      // Live process of this session with a status we do not know (newer Claude Code version): it is open.
      // Counts as busy, which rings the bell (the message waits in its queue), instead of "unknown" with no bell.
      return "busy";
    } catch {
      // unreadable file: move on
    }
  }
  return validEntries > 0 ? "closed" : "unknown";
}
