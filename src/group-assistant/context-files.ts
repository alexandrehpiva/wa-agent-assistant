/**
 * Context files of the group assistant: the DAEMON reads them, never the model (its profile has no `Read`). Each
 * `contextFiles` entry is a file, a directory (the `.md` and `.txt` files inside, not descending, newest first) or a
 * name with a `*` wildcard (the ones with the newest names, in descending order). A path that falls in a sensitive
 * area (daemon state, keys, user configuration, Keychain, `.env`) or that is not text is discarded.
 */
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, join, sep } from "node:path";
import { GROUP_LIMITS } from "./constants.js";

export const CONTEXT_TEXT_EXTENSIONS: readonly string[] = [".md", ".txt"];
/** How many files a directory contributes (the newest). */
export const CONTEXT_DIR_MAX_FILES = 8;

export interface ContextFilesPort {
  /** Files the configuration entry stands for, in the order they enter the context. */
  expand(entry: string): Promise<string[]>;
  /** File text, cut at `maxChars`; `null` if it cannot be read. */
  read(path: string, maxChars: number): Promise<string | null>;
}

/** Directories and files the context never reads, under HOME and the daemon state. */
export function forbiddenContextRoots(home: string, stateDir: string): string[] {
  return [
    stateDir,
    join(home, ".wa-agent"),
    join(home, ".ssh"),
    join(home, ".aws"),
    join(home, ".gnupg"),
    join(home, ".config"),
    join(home, ".claude"),
    join(home, ".docker"),
    join(home, ".kube"),
    join(home, "Library"),
  ];
}

export function isForbiddenContextPath(path: string, roots: readonly string[]): boolean {
  const name = basename(path);
  if (name === ".env" || name.startsWith(".env.")) return true;
  if (name === ".netrc" || name === ".npmrc" || name === ".pgpass") return true;
  return roots.some((root) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep));
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`);
}

const isText = (path: string): boolean => CONTEXT_TEXT_EXTENSIONS.includes(extname(path).toLowerCase());

export function createContextFiles(options: { home: string; stateDir: string }): ContextFilesPort {
  const roots = forbiddenContextRoots(options.home, options.stateDir);
  const safe = async (path: string): Promise<string | null> => {
    try {
      const real = await realpath(path);
      return isForbiddenContextPath(real, roots) || isForbiddenContextPath(path, roots) ? null : real;
    } catch {
      return null;
    }
  };
  return {
    async expand(entry) {
      const found: string[] = [];
      if (basename(entry).includes("*")) {
        const re = globToRegExp(basename(entry));
        const names = await readdir(dirname(entry)).catch(() => [] as string[]);
        const matches = names
          .filter((name) => re.test(name) && isText(name))
          .sort((a, b) => b.localeCompare(a));
        found.push(
          ...matches.slice(0, GROUP_LIMITS.globMaxMatches).map((name) => join(dirname(entry), name)),
        );
      } else {
        const info = await stat(entry).catch(() => null);
        if (info?.isDirectory()) {
          const names = (await readdir(entry).catch(() => [] as string[])).filter(isText);
          const dated = await Promise.all(
            names.map(async (name) => ({
              path: join(entry, name),
              at: (await stat(join(entry, name)).catch(() => null))?.mtimeMs ?? 0,
            })),
          );
          found.push(
            ...dated
              .sort((a, b) => b.at - a.at)
              .slice(0, CONTEXT_DIR_MAX_FILES)
              .map((d) => d.path),
          );
        } else if (info?.isFile() && isText(entry)) found.push(entry);
      }
      const checked: string[] = [];
      for (const path of found) {
        const real = await safe(path);
        if (real !== null) checked.push(path);
      }
      return checked;
    },
    async read(path, maxChars) {
      try {
        if ((await safe(path)) === null) return null;
        const text = await readFile(path, "utf8");
        return text.length > maxChars ? `${text.slice(0, maxChars)}\n[cut]` : text;
      } catch {
        return null;
      }
    },
  };
}
