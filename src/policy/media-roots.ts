/**
 * Validation of the `policy.mediaRoots` roots: absolute, canonical (symlinks resolved), and never covering
 * the state directory (`db.sqlite`, `config.json`, tokens) or the session directory (`auth/`). Without this,
 * a root such as `~` or `~/.wa-agent` would let the agent send its own WhatsApp session as "media".
 */
import { realpath } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { WaError } from "../core/types.js";

function isSameOrInside(dir: string, parent: string): boolean {
  return dir === parent || dir.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

/**
 * true if `root` (already canonical) is the state directory, any ancestor of it, `auth/`, or anything inside
 * `auth/`. Ordinary state subfolders (`outbox/`, `media/`) do not count: `outbox/` is the default.
 */
export function overlapsProtectedDirs(root: string, stateDir: string): boolean {
  const authDir = join(stateDir, "auth");
  return (
    isSameOrInside(stateDir, root) || // the root is the state dir or an ancestor of it (also covers auth)
    isSameOrInside(root, authDir) // the root is auth or is inside it
  );
}

async function realpathOrResolve(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

/**
 * Canonicalizes the roots (realpath when they exist; `resolve` when they do not yet) and rejects those that
 * cover the state. The state directory is canonicalized too, so a symlink pointing at it cannot escape.
 */
export async function canonicalizeMediaRoots(roots: string[], stateDir: string): Promise<string[]> {
  const state = await realpathOrResolve(stateDir);
  const out: string[] = [];
  for (const root of roots) {
    const canonical = await realpathOrResolve(root);
    if (overlapsProtectedDirs(canonical, state)) {
      throw new WaError(
        "INVALID_INPUT",
        `policy.mediaRoots entry "${root}" is the wa-agent state directory, one of its parents, or inside its auth directory: ` +
          "that would let an agent send the WhatsApp session or database as media. Use a dedicated folder such as the outbox directory.",
        { setting: "policy.mediaRoots" },
      );
    }
    out.push(canonical);
  }
  return out;
}
