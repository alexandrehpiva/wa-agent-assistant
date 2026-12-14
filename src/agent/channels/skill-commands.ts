import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ChatCommand } from "@wa-agent/contracts";

const DESCRIPTION_MAX = 600;
const NAME_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}_:.-]{0,63}$/u;
/** How long a read of the skill folders is reused: typing `/` repeatedly must not read hundreds of files. */
const CACHE_MS = 30_000;

/** Value of one top-level key of a SKILL.md front matter (inline, quoted, or a `>`/`|` block). */
function frontMatterValue(lines: readonly string[], key: string): string | null {
  const start = lines.findIndex((line) => line.startsWith(`${key}:`));
  if (start < 0) return null;
  const first = (lines[start] ?? "").slice(key.length + 1).trim();
  if (!/^[>|][+-]?$/.test(first)) return unquote(first);
  const parts: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line !== "" && !/^\s/.test(line)) break;
    parts.push(line.trim());
  }
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

function unquote(value: string): string {
  const quoted = /^(["'])([\s\S]*)\1$/.exec(value);
  return quoted ? (quoted[2] ?? "") : value;
}

/** Name and description of a SKILL.md, or null when it has no usable front matter. */
export function parseSkillFile(text: string, folderName: string): ChatCommand | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!match) return null;
  const lines = (match[1] ?? "").split(/\r?\n/);
  const name = frontMatterValue(lines, "name") ?? folderName;
  if (!NAME_PATTERN.test(name)) return null;
  const description = (frontMatterValue(lines, "description") ?? "").slice(0, DESCRIPTION_MAX);
  return { name, description, kind: "skill" };
}

/** Skills found directly under each folder (`<dir>/<skill>/SKILL.md`). A folder that cannot be read counts as empty. */
export function readSkillCommands(dirs: readonly string[], origin: string): ChatCommand[] {
  const found = new Map<string, ChatCommand>();
  for (const dir of dirs) {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries.sort()) {
      try {
        const file = join(dir, entry, "SKILL.md");
        if (!statSync(file).isFile()) continue;
        const skill = parseSkillFile(readFileSync(file, "utf8"), entry);
        if (skill && !found.has(skill.name)) found.set(skill.name, { ...skill, origin });
      } catch {
        // A folder without SKILL.md or an unreadable one is skipped.
      }
    }
  }
  return [...found.values()];
}

/** Reads the skills once per `CACHE_MS`. */
export function cachedSkillCommands(
  dirs: () => readonly string[],
  origin: string,
  now: () => number,
): () => readonly ChatCommand[] {
  let at = Number.NEGATIVE_INFINITY;
  let key = "";
  let value: readonly ChatCommand[] = [];
  return () => {
    const current = dirs();
    const id = current.join("\n");
    if (id === key && now() - at < CACHE_MS) return value;
    value = readSkillCommands(current, origin);
    key = id;
    at = now();
    return value;
  };
}
