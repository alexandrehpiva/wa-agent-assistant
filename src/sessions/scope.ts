/**
 * Session access scope (see the threat model): allowed roots and denied patterns, both evaluated against the
 * `cwd` RECORDED in the transcript (the project directory name is a lossy encoding).
 * For writes (send/create), the directory must resolve through `realpath` to inside the roots.
 */
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { SessionsError } from "./errors.js";

/** Converts a glob (`**`, `*`, `?`) into an anchored regex over `/`-separated paths. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        const slashAfter = glob[i + 2] === "/";
        const slashBefore = i > 0 && glob[i - 1] === "/";
        if (slashAfter) {
          re += "(?:.*/)?";
          i += 2;
        } else if (slashBefore && i + 2 >= glob.length) {
          // Trailing `/**`: the directory itself and everything below it (the preceding `/` was already emitted).
          re = `${re.slice(0, -1)}(?:/.*)?`;
          i += 1;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`);
}

function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

/** `child` is at or below `root` (lexical, already normalized). */
export function isInside(root: string, child: string): boolean {
  const rel = path.relative(root, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function realOrSelf(p: string): Promise<string> {
  try {
    return await realpath(p);
  } catch {
    return path.resolve(p);
  }
}

export interface ScopeConfig {
  roots: readonly string[];
  denyPatterns: readonly string[];
  /** Owner's home: a cwd that is the home or an ancestor of it is never accepted for writing, even without roots. */
  home?: string;
  /**
   * Work directories of the sessions the assistant creates (`assistant.sessions.workDir`). They are valid for reading
   * and writing even outside `roots` (the owner configured them for that), without making `roots` a restrictive list
   * when it is empty. Denied patterns and the home rule still apply.
   */
  workDirs?: readonly string[];
}

export class SessionScope {
  private readonly deny: RegExp[];
  private rootsCache: string[] | null = null;

  constructor(private readonly config: ScopeConfig) {
    this.deny = config.denyPatterns.map(globToRegExp);
  }

  get restrictsRoots(): boolean {
    return this.config.roots.length > 0;
  }

  /** Normalized roots: the configured path and its `realpath` (a project may have been recorded under either). */
  private async roots(): Promise<string[]> {
    if (this.rootsCache) return this.rootsCache;
    const out = new Set<string>();
    for (const r of this.config.roots) {
      out.add(path.resolve(r));
      out.add(await realOrSelf(r));
    }
    this.rootsCache = [...out];
    return this.rootsCache;
  }

  /** `p` is inside a work directory (lexical and `realpath`). */
  private async inWorkDir(p: string): Promise<boolean> {
    const dirs = this.config.workDirs ?? [];
    if (dirs.length === 0) return false;
    const resolved = path.resolve(p);
    const real = await realOrSelf(p);
    for (const d of dirs) {
      const candidates = [path.resolve(d), await realOrSelf(d)];
      if (candidates.some((c) => isInside(c, resolved) || isInside(c, real))) return true;
    }
    return false;
  }

  isDenied(cwd: string): boolean {
    const p = toPosix(path.resolve(cwd));
    return this.deny.some((re) => re.test(p));
  }

  /** Read: an unknown `cwd` is only accepted when no roots are configured; a denied pattern always wins. */
  async allowsRead(cwd: string | null): Promise<boolean> {
    if (cwd === null) return !this.restrictsRoots;
    if (this.isDenied(cwd)) return false;
    if (!this.restrictsRoots) return true;
    if (await this.inWorkDir(cwd)) return true;
    const resolved = path.resolve(cwd);
    return (await this.roots()).some((root) => isInside(root, resolved));
  }

  /**
   * Write: the directory exists, its `realpath` (which follows symlinks) falls inside some real root and no
   * denied pattern matches the resolved path. `requireRoots` (creation) refuses when there are no roots.
   */
  async resolveWriteDir(dir: string, opts: { requireRoots: boolean }): Promise<string> {
    if (!path.isAbsolute(dir)) {
      throw new SessionsError("WRITE_SCOPE_DENIED", "the project directory must be an absolute path");
    }
    let real: string;
    try {
      real = await realpath(dir);
      if (!(await stat(real)).isDirectory()) throw new Error("not a directory");
    } catch {
      throw new SessionsError("WRITE_SCOPE_DENIED", "the project directory does not exist");
    }
    // The work directory counts by its real path (a link inside it that points outside does not count).
    const workDir = await this.inWorkDir(real);
    if (opts.requireRoots && !this.restrictsRoots && !workDir) {
      throw new SessionsError(
        "WRITE_SCOPE_DENIED",
        "creating sessions requires assistant.sessions.roots to be configured",
      );
    }
    if (this.isDenied(real) || this.isDenied(dir)) {
      throw new SessionsError("WRITE_SCOPE_DENIED", "the project directory matches a denied pattern");
    }
    if (this.config.home) {
      const home = await realOrSelf(this.config.home);
      // The home and everything above it (`/`, `/Users`) would let the child edit dotfiles, keys and login agents.
      if (isInside(real, home)) {
        throw new SessionsError(
          "WRITE_SCOPE_DENIED",
          "the project directory is the home folder or contains it; pick a project folder inside it",
        );
      }
    }
    if (this.restrictsRoots && !workDir) {
      const realRoots = await Promise.all(this.config.roots.map(realOrSelf));
      if (!realRoots.some((root) => isInside(root, real))) {
        throw new SessionsError("WRITE_SCOPE_DENIED", "the project directory is outside the allowed roots");
      }
    }
    return real;
  }
}
