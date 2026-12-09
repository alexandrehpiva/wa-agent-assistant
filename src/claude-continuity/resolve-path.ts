/**
 * Locates the `.jsonl` of a Claude Code session (same criterion as SessionCatalog.locate).
 */
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { WaError } from "../core/types.js";

const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function resolveClaudeJsonlPath(claudeDir: string, rawId: string): Promise<string> {
  if (!SESSION_ID_RE.test(rawId)) throw new WaError("INVALID_INPUT", "the session id must be a UUID");
  const id = rawId.toLowerCase();
  const projectsDir = path.join(claudeDir, "projects");
  let dirs: string[] = [];
  try {
    dirs = (await readdir(projectsDir, { withFileTypes: true }))
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    dirs = [];
  }
  const hits: string[] = [];
  for (const dir of dirs) {
    const file = path.join(projectsDir, dir, `${id}.jsonl`);
    try {
      if ((await stat(file)).isFile()) hits.push(file);
    } catch {
      // skip
    }
  }
  if (hits.length > 1) {
    throw new WaError("AMBIGUOUS_CHAT", "more than one project holds this Claude session id");
  }
  if (hits.length === 0) throw new WaError("NOT_FOUND", "Claude session not found");
  return hits[0] as string;
}
