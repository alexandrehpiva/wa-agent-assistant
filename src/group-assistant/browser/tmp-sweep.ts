/**
 * Temporary directories of the group browser (empty profile and the copy of the owner's cookies). Each run deletes its
 * own at the end; if the daemon dies midway, they are left in `$TMPDIR`. The sweep deletes the ones too old to belong
 * to a run in progress.
 */
import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";

export const GROUP_BROWSER_TMP_PREFIX = "wa-group-browser-";
export const GROUP_PROFILE_TMP_PREFIX = "wa-group-profile-";

/** No group browser run lasts this long: an older directory is a leftover. */
export const STALE_TMP_AGE_MS = 2 * 3_600_000;

/** Deletes leftovers with the group prefixes in `root`; returns how many. Never throws. */
export async function sweepStaleGroupTempDirs(
  root: string,
  now: number,
  maxAgeMs: number = STALE_TMP_AGE_MS,
): Promise<number> {
  let removed = 0;
  try {
    for (const name of await readdir(root)) {
      if (!name.startsWith(GROUP_BROWSER_TMP_PREFIX) && !name.startsWith(GROUP_PROFILE_TMP_PREFIX)) continue;
      const path = join(root, name);
      try {
        const info = await stat(path);
        if (!info.isDirectory() || now - info.mtimeMs < maxAgeMs) continue;
        await rm(path, { recursive: true, force: true });
        removed += 1;
      } catch {
        // Vanished during the sweep or no permission: carry on with the others.
      }
    }
  } catch {
    // Unreadable root directory: nothing to sweep.
  }
  return removed;
}
