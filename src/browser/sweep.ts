/**
 * Cleanup of the browser output folder: files older than the retention period are removed, and if the total
 * still exceeds the cap the oldest files go first. Does not descend into subfolders or follow symlinks.
 */
import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

export interface SweepOptions {
  retentionDays: number;
  maxBytes: number;
  now: number;
}

export interface SweepResult {
  removed: number;
  freedBytes: number;
  remainingBytes: number;
}

const DAY_MS = 86_400_000;

export async function sweepBrowserOutput(dir: string, opts: SweepOptions): Promise<SweepResult> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return { removed: 0, freedBytes: 0, remainingBytes: 0 };
  }
  const files: { path: string; size: number; mtime: number }[] = [];
  for (const name of names) {
    const path = join(dir, name);
    try {
      const info = await lstat(path);
      if (info.isFile()) files.push({ path, size: info.size, mtime: info.mtimeMs });
    } catch {
      // vanished in the meantime
    }
  }
  let removed = 0;
  let freed = 0;
  const drop = async (file: { path: string; size: number }): Promise<void> => {
    try {
      await rm(file.path, { force: true });
      removed += 1;
      freed += file.size;
    } catch {
      // best effort
    }
  };
  const cutoff = opts.now - opts.retentionDays * DAY_MS;
  const kept: typeof files = [];
  for (const file of files) {
    if (file.mtime < cutoff) await drop(file);
    else kept.push(file);
  }
  kept.sort((a, b) => a.mtime - b.mtime);
  let total = kept.reduce((sum, file) => sum + file.size, 0);
  for (const file of kept) {
    if (total <= opts.maxBytes) break;
    await drop(file);
    total -= file.size;
  }
  return { removed, freedBytes: freed, remainingBytes: total };
}
