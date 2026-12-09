/**
 * Skills of the group assistant. The DAEMON reads them: each `skills` entry in the group's configuration is a name
 * (`~/.claude/skills/<name>/SKILL.md`) or an absolute path (the skill directory or the `SKILL.md` itself). The text
 * enters the prompt as an instruction from the OWNER (the list only changes through the human gate, with the
 * authenticator code), never as third-party data. A skill does NOT grant tools: the group's profile keeps the tools
 * allowed by the configuration, and whatever a skill asks beyond that (Bash, file writes, `eval`) simply does not exist
 * for the model.
 */
import { readFile, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { forbiddenContextRoots, isForbiddenContextPath } from "./context-files.js";

export const SKILL_FILE = "SKILL.md";
/** Cap on a skill's text in the prompt (the rest is cut). */
export const SKILL_MAX_CHARS = 20_000;
const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

export interface LoadedSkill {
  /** Short name (the directory's). */
  name: string;
  text: string;
}

export interface SkillsPort {
  load(entries: readonly string[]): Promise<LoadedSkill[]>;
}

/** Strips the `---` header (metadata) from the start of the file. */
export function stripFrontmatter(text: string): string {
  if (!text.startsWith("---")) return text;
  const end = text.indexOf("\n---", 3);
  if (end < 0) return text;
  return text.slice(end + 4).replace(/^\s+/, "");
}

export function createSkills(options: {
  home: string;
  stateDir: string;
  log?: (message: string) => void;
}): SkillsPort {
  // `.claude` is where skills come from; the other sensitive areas stay forbidden.
  const claudeDir = join(options.home, ".claude");
  const roots = forbiddenContextRoots(options.home, options.stateDir).filter((r) => r !== claudeDir);
  const resolve = async (entry: string): Promise<string | null> => {
    let file: string;
    if (isAbsolute(entry)) {
      const info = await stat(entry).catch(() => null);
      if (!info) return null;
      file = info.isDirectory() ? join(entry, SKILL_FILE) : entry;
    } else if (SKILL_NAME.test(entry)) {
      file = join(claudeDir, "skills", entry, SKILL_FILE);
    } else return null;
    if (basename(file) !== SKILL_FILE) return null;
    const real = await realpath(file).catch(() => null);
    if (!real || basename(real) !== SKILL_FILE) return null;
    if (isForbiddenContextPath(real, roots) || isForbiddenContextPath(file, roots)) return null;
    return real;
  };
  return {
    async load(entries) {
      const out: LoadedSkill[] = [];
      for (const entry of entries) {
        const file = await resolve(entry);
        if (!file) {
          options.log?.(`skill not loaded: ${basename(entry)}`);
          continue;
        }
        const raw = await readFile(file, "utf8").catch(() => null);
        if (raw === null) continue;
        const folder = basename(join(file, ".."));
        out.push({ name: folder, text: stripFrontmatter(raw).slice(0, SKILL_MAX_CHARS) });
      }
      return out;
    },
  };
}
