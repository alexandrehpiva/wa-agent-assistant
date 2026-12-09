/**
 * Invokes the `claude-session` CLI.
 */
import { execFile } from "node:child_process";
import { copyFile } from "node:fs/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface ClaudeSessionCliPorts {
  exec: typeof execFileAsync;
  resolveCommand: () => string;
}

export async function runClaudeSession(
  ports: ClaudeSessionCliPorts,
  args: string[],
  timeoutMs = 30_000,
): Promise<{ stdout: string; stderr: string }> {
  const command = ports.resolveCommand();
  const { stdout, stderr } = await ports.exec(command, args, {
    timeout: timeoutMs,
    encoding: "utf8",
    maxBuffer: 2 * 1024 * 1024,
  });
  return { stdout: String(stdout), stderr: String(stderr) };
}

/** JSON output of `claude-session` (leaf and check), or `null` if it is not a JSON object. */
export function parseSessionJson(stdout: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(stdout);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const UUID_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

export function parseLeafOutput(stdout: string): { leafUuid: string; stamp: string } {
  // The CLI prints JSON with `leafUuid` and `stamp` (SIZE:MTIME_NS). Without JSON, only a labeled field counts: never
  // the first loose `N:N` in the output (it could be a time of day) nor an arbitrary UUID.
  const json = parseSessionJson(stdout);
  const stamp =
    (typeof json?.stamp === "string" ? json.stamp : undefined) ?? stdout.match(/\bstamp\W+(\d+:\d+)\b/i)?.[1];
  const leafUuid =
    (typeof json?.leafUuid === "string" ? json.leafUuid : undefined) ??
    stdout.match(new RegExp(`leafUuid\\W+(${UUID_PATTERN})`, "i"))?.[1];
  if (
    !stamp ||
    !/^\d+:\d+$/.test(stamp) ||
    !leafUuid ||
    !new RegExp(`^${UUID_PATTERN}$`, "i").test(leafUuid)
  ) {
    throw new Error(`claude-session leaf output not parseable: ${stdout.slice(0, 300)}`);
  }
  return { leafUuid: leafUuid.toLowerCase(), stamp };
}

export async function backupJsonl(jsonlPath: string, now = new Date()): Promise<string> {
  const stamp = now.toISOString().replaceAll(":", "-").replaceAll(".", "-");
  const dest = `${jsonlPath}.bak-${stamp}`;
  await copyFile(jsonlPath, dest);
  return dest;
}

export const realClaudeSessionPorts = (command: string): ClaudeSessionCliPorts => ({
  exec: execFileAsync,
  resolveCommand: () => command,
});
