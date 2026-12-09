/**
 * Where Claude Code looks for a session's inbox hook. Rule from the official docs
 * (https://code.claude.com/docs/en/settings, read on 2026-11-24): "Claude Code reads the shared `.claude/settings.json`
 * from the session's primary working directory"; "If you start Claude Code in a subdirectory of a git repository, it
 * reads and writes [`settings.local.json`] at the repository root"; versions before 2.1.211 kept the local file in the
 * starting directory and it is still read. The user's file is `~/.claude/settings.json`.
 *
 * The PRIMARY directory is not the `cwd` the catalog shows (it changes when the session moves into a subfolder): it is
 * the transcript's project, `~/.claude/projects/<directory with every non-letter-or-digit replaced by "-">/<id>.jsonl`.
 * The folder name loses information, so the daemon tests the `cwd` and each of its ancestors and keeps the one with the
 * same encoded name. Without a transcript (new session, no turn yet), the `cwd` applies.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

/** Name of the project folder in `~/.claude/projects/`: every character that is not an ASCII letter or digit becomes `-`. */
export function encodeProjectDir(dir: string): string {
  return dir.replace(/[^A-Za-z0-9]/g, "-");
}

/** The directory itself and its ancestors, from the deepest to the root. */
function selfAndAncestors(dir: string): string[] {
  const out: string[] = [];
  let current = path.resolve(dir);
  for (;;) {
    out.push(current);
    const parent = path.dirname(current);
    if (parent === current) return out;
    current = parent;
  }
}

/** The ancestor (or the `cwd` itself) whose encoded name is the transcript's project folder. */
export function primaryDirOf(cwd: string, projectFolderName: string): string | null {
  return selfAndAncestors(cwd).find((d) => encodeProjectDir(d) === projectFolderName) ?? null;
}

/** Project folder of the session transcript (`~/.claude/projects/<folder>/<id>.jsonl`), or `null`. */
export function transcriptProjectFolder(projectsDir: string, sessionId: string): string | null {
  let dirs: string[];
  try {
    dirs = readdirSync(projectsDir);
  } catch {
    return null;
  }
  for (const dir of dirs) {
    try {
      if (statSync(path.join(projectsDir, dir, `${sessionId}.jsonl`)).isFile()) return dir;
    } catch {
      // keep looking
    }
  }
  return null;
}

/** Root of the git repository that contains `dir` (`.git` folder or file), or `null`. */
export function gitRootOf(dir: string, exists: (p: string) => boolean = existsSync): string | null {
  return selfAndAncestors(dir).find((d) => exists(path.join(d, ".git"))) ?? null;
}

export interface HookScopeInput {
  home: string;
  /** `cwd` the catalog knows (may be a subfolder of the primary directory), or `null`. */
  cwd: string | null;
  /** Project folder of the transcript (from `transcriptProjectFolder`), or `null`. */
  projectFolder: string | null;
  exists?: (p: string) => boolean;
}

/**
 * Settings files that apply to the session, under Claude Code's rule: the user's, the shared and the local file of the
 * primary directory, and the local file at the git root. The `cwd` only counts when it IS the primary directory.
 */
export function sessionSettingsFiles(input: HookScopeInput): string[] {
  const files = [path.join(input.home, ".claude", "settings.json")];
  if (!input.cwd) return files;
  const primary = (input.projectFolder ? primaryDirOf(input.cwd, input.projectFolder) : null) ?? input.cwd;
  files.push(
    path.join(primary, ".claude", "settings.json"),
    path.join(primary, ".claude", "settings.local.json"),
  );
  const git = gitRootOf(primary, input.exists);
  if (git && git !== primary) files.push(path.join(git, ".claude", "settings.local.json"));
  return files;
}
