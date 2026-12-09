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

/** PIDs that have the file open (`lsof`). Empty = nobody holding it. */
export async function lsofPids(filePath: string): Promise<number[]> {
  try {
    const { stdout } = await execFileAsync("/usr/sbin/lsof", ["-t", "--", filePath], {
      timeout: 5000,
      encoding: "utf8",
    });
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
