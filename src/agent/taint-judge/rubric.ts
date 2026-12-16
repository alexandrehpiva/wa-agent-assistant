/**
 * The rubric of the judge: `skills/untrusted-content-judge/SKILL.md` in the repository. The build copies it next to this
 * file (`dist/agent/taint-judge/SKILL.md`); in the source tree it is read from the repository's `skills/` folder.
 * Without a readable rubric there is no judge (the marks stay as they always were).
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

export const RUBRIC_FILE = "SKILL.md";
const CANDIDATES = [
  new URL(`./${RUBRIC_FILE}`, import.meta.url),
  new URL(`../../../skills/untrusted-content-judge/${RUBRIC_FILE}`, import.meta.url),
];

export interface Rubric {
  text: string;
  /** Short hash of the rubric: part of the cache key, so a new rubric never reuses an old verdict. */
  version: string;
}

function stripFrontmatter(text: string): string {
  if (!text.startsWith("---")) return text;
  const end = text.indexOf("\n---", 3);
  return end < 0 ? text : text.slice(end + 4).replace(/^\s+/, "");
}

export async function loadRubric(): Promise<Rubric | null> {
  for (const url of CANDIDATES) {
    try {
      const text = stripFrontmatter(await readFile(fileURLToPath(url), "utf8")).trim();
      if (text === "") continue;
      return { text, version: createHash("sha256").update(text).digest("hex").slice(0, 12) };
    } catch {
      // Try the next place.
    }
  }
  return null;
}
