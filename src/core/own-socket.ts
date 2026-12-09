/**
 * Trust in a local Unix socket: used by the vault client (`daemon/vault-link`) and by the owner-channel server
 * (`owner-channel/server`), which follow the same rule.
 */
import { lstatSync } from "node:fs";
import { dirname } from "node:path";

const GROUP_OR_WORLD_WRITABLE = 0o022;

/** A socket owned by the current user, not a symlink, in a directory owned by the user and not writable by group or others. */
export function isOwnSocket(path: string, uid: number | undefined = process.getuid?.()): boolean {
  if (uid === undefined) return false;
  try {
    const socket = lstatSync(path);
    if (!socket.isSocket() || socket.uid !== uid) return false;
    return isOwnDirectory(dirname(path), uid);
  } catch {
    return false;
  }
}

/** A real directory (not a link), owned by the current user and not writable by group or others. */
export function isOwnDirectory(path: string, uid: number | undefined = process.getuid?.()): boolean {
  if (uid === undefined) return false;
  try {
    const dir = lstatSync(path);
    return (
      dir.isDirectory() &&
      !dir.isSymbolicLink() &&
      dir.uid === uid &&
      (dir.mode & GROUP_OR_WORLD_WRITABLE) === 0
    );
  } catch {
    return false;
  }
}
