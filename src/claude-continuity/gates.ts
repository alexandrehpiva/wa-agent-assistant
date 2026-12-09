/**
 * Gates before writing to the JSONL.
 */
import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface LiveClaudeHolder {
  pid: number;
  sessionFile: string;
}

/**
 * `lsof` lives in /usr/sbin on macOS and /usr/bin on Linux; both are normally on PATH, so it is resolved there.
 * The fixed macOS path is only a fallback for a daemon started with a stripped PATH.
 */
const LSOF_COMMANDS = ["lsof", "/usr/sbin/lsof"] as const;

/** PIDs that have the file open (`lsof`). Empty = nobody holding it. */
export async function lsofPids(filePath: string): Promise<number[]> {
  try {
    const { stdout } = await runLsof(filePath);
    return stdout
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => Number(s))
      .filter((n) => Number.isInteger(n) && n > 0);
  } catch (err) {
    const code = (err as { code?: number | string }).code;
    // lsof exit 1 = nobody
    if (code === 1 || code === "1") return [];
    throw err;
  }
}

async function runLsof(filePath: string): Promise<{ stdout: string }> {
  let lastError: unknown;
  for (const command of LSOF_COMMANDS) {
    try {
      return await execFileAsync(command, ["-t", "--", filePath], { timeout: 5000, encoding: "utf8" });
    } catch (err) {
      if ((err as { code?: number | string }).code !== "ENOENT") throw err;
      lastError = err;
    }
  }
  throw lastError;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Entries in `~/.claude/sessions/*.json` that point to this session with a live PID.
 */
export async function liveClaudeSessionHolders(
  sessionsDir: string,
  sessionId: string,
): Promise<LiveClaudeHolder[]> {
  const wanted = sessionId.toLowerCase();
  let files: string[] = [];
  try {
    files = (await readdir(sessionsDir)).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  const holders: LiveClaudeHolder[] = [];
  for (const file of files) {
    const full = path.join(sessionsDir, file);
    try {
      const raw = await readFile(full, "utf8");
      const data = JSON.parse(raw) as { sessionId?: string; pid?: number };
      if (typeof data.sessionId !== "string" || data.sessionId.toLowerCase() !== wanted) continue;
      const pid = typeof data.pid === "number" ? data.pid : Number(path.basename(file, ".json"));
      if (!Number.isInteger(pid) || pid <= 0) continue;
      if (!pidAlive(pid)) continue;
      holders.push({ pid, sessionFile: full });
    } catch {}
  }
  return holders;
}

export type ContinuityGateResult =
  | { ok: true }
  | { ok: false; reason: "jsonl_open" | "live_client"; pids: number[] };

export async function checkClaudeContinuityGates(input: {
  jsonlPath: string;
  sessionId: string;
  sessionsDir: string;
}): Promise<ContinuityGateResult> {
  const openPids = await lsofPids(input.jsonlPath);
  if (openPids.length > 0) return { ok: false, reason: "jsonl_open", pids: openPids };
  const holders = await liveClaudeSessionHolders(input.sessionsDir, input.sessionId);
  if (holders.length > 0) {
    return { ok: false, reason: "live_client", pids: holders.map((h) => h.pid) };
  }
  return { ok: true };
}
