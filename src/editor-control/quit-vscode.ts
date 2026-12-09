/**
 * Quits Visual Studio Code (not Cursor) to free Claude Code sessions.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface QuitVscodePorts {
  exec: typeof execFileAsync;
  sleep: (ms: number) => Promise<void>;
  listPids: () => Promise<number[]>;
  kill: (pid: number, signal?: NodeJS.Signals) => void;
}

const VSCODE_APP = "/Applications/Visual Studio Code.app";

/** PIDs whose command is the main VS Code app (not stray generic helpers). */
export function filterVscodeMainPids(processes: readonly { pid: number; command: string }[]): number[] {
  return processes
    .filter((p) => {
      const cmd = p.command;
      if (!cmd.includes("Visual Studio Code.app")) return false;
      if (cmd.includes("Cursor.app")) return false;
      // Prefer the app executable / Electron main, not every helper.
      return (
        cmd.includes("/Contents/MacOS/Electron") ||
        cmd.includes("/Contents/MacOS/Visual Studio Code") ||
        /Visual Studio Code\.app\/Contents\/MacOS\//.test(cmd)
      );
    })
    .map((p) => p.pid);
}

export async function quitVisualStudioCode(
  ports: QuitVscodePorts,
  options?: { waitMs?: number },
): Promise<{ quit: "graceful" | "killed" | "already_closed"; pidsBefore: number[]; pidsAfter: number[] }> {
  const waitMs = options?.waitMs ?? 15_000;
  const before = await ports.listPids();
  if (before.length === 0) return { quit: "already_closed", pidsBefore: [], pidsAfter: [] };

  try {
    await ports.exec("/usr/bin/osascript", ["-e", 'tell application "Visual Studio Code" to quit'], {
      timeout: 20_000,
      encoding: "utf8",
    });
  } catch {
    // continues to wait / kill
  }

  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const now = await ports.listPids();
    if (now.length === 0) return { quit: "graceful", pidsBefore: before, pidsAfter: [] };
    await ports.sleep(500);
  }

  const still = await ports.listPids();
  for (const pid of still) {
    try {
      ports.kill(pid, "SIGTERM");
    } catch {
      // ignore
    }
  }
  await ports.sleep(1500);
  const after = await ports.listPids();
  return { quit: after.length === 0 ? "killed" : "killed", pidsBefore: before, pidsAfter: after };
}

export async function listVscodeMainPidsViaPs(): Promise<number[]> {
  const { stdout } = await execFileAsync("/bin/ps", ["-ax", "-o", "pid=,command="], {
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    timeout: 10_000,
  });
  const rows: { pid: number; command: string }[] = [];
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = /^(\d+)\s+(.*)$/.exec(trimmed);
    if (!m) continue;
    rows.push({ pid: Number(m[1]), command: m[2] ?? "" });
  }
  return filterVscodeMainPids(rows);
}

export const realQuitVscodePorts = (): QuitVscodePorts => ({
  exec: execFileAsync,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  listPids: listVscodeMainPidsViaPs,
  kill: (pid, signal) => {
    process.kill(pid, signal);
  },
});

export { VSCODE_APP };
