/**
 * Private copy of the media of a group send.
 *
 * The confirmation card shows the owner the media and the sha256 of its bytes. For the "yes" to apply to THOSE bytes,
 * the daemon copies the file at preparation time into a folder of its own (0700, file 0600), following no links on
 * read or write, and sends the group exactly that copy, which is deleted afterwards. The requester may replace the
 * original file during the 15 minutes the card is open: that changes nothing about what is sent.
 */

import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, realpath, rm } from "node:fs/promises";
import { extname, join, sep } from "node:path";
import { WaError } from "../core/types.js";
import { t } from "../i18n/index.js";

/** Folder (inside the state directory) holding media copies that wait for the group card. */
export const GROUP_MEDIA_DIRNAME = "group-media";

export interface MediaSnapshot {
  /** Path of the private copy: the only one handed to the driver for the group and for the preview in the owner's chat. */
  path: string;
  /** sha256 (hex) of the copied bytes. */
  sha256: string;
  sizeBytes: number;
}

/** Safe extension for the copy (the driver infers the type from the extension when the mimetype is missing). */
function safeExtension(source: string): string {
  const ext = extname(source).toLowerCase();
  return /^\.[a-z0-9]{1,8}$/.test(ext) ? ext : "";
}

/** Creates (or checks) the private folder: a real directory, not a link, owned by the current user, mode 0700. */
export async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new WaError("INTERNAL", "The private media folder is not a plain directory. Nothing was sent.");
  }
  if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
    throw new WaError("INTERNAL", "The private media folder belongs to another user. Nothing was sent.");
  }
  if ((info.mode & 0o777) !== 0o700) await chmod(dir, 0o700);
}

/**
 * Copies `sourcePath` (already validated by `validateMediaPath`, real path) into `dir`. Reading uses `O_NOFOLLOW` (a
 * file swapped for a link between validation and copy is refused) and checks that it is a regular file within
 * `maxBytes`; writing uses `O_EXCL | O_NOFOLLOW` with mode 0600. Returns the sha256 of the copied bytes.
 */
export async function snapshotMedia(
  sourcePath: string,
  options: { dir: string; maxBytes: number },
): Promise<MediaSnapshot> {
  await ensurePrivateDir(options.dir);
  const denied = new WaError("INVALID_INPUT", t("misc.groupMediaSnapshot.notReadable"));
  const source = await open(sourcePath, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null);
  if (!source) throw denied;
  let bytes: Buffer;
  try {
    const info = await source.stat();
    if (!info.isFile()) throw denied;
    if (info.size > options.maxBytes) {
      throw new WaError(
        "INVALID_INPUT",
        t("misc.groupMediaSnapshot.tooLarge", { size: info.size, limit: options.maxBytes }),
        { sizeBytes: info.size, maxMediaBytes: options.maxBytes },
      );
    }
    bytes = await source.readFile();
  } finally {
    await source.close();
  }
  if (bytes.length > options.maxBytes) throw denied;
  const target = join(options.dir, `${randomUUID()}${safeExtension(sourcePath)}`);
  const out = await open(
    target,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await out.writeFile(bytes);
    await out.sync();
  } catch (error) {
    await out.close().catch(() => undefined);
    await rm(target, { force: true });
    throw error;
  }
  await out.close();
  return { path: target, sha256: createHash("sha256").update(bytes).digest("hex"), sizeBytes: bytes.length };
}

/** Is the copy really inside the private folder (after `realpath`)? Guard for the preview sent to the owner's chat. */
export async function isInsideSnapshotDir(path: string, dir: string): Promise<boolean> {
  try {
    const [realDir, realFile] = await Promise.all([realpath(dir), realpath(path)]);
    const info = await lstat(realFile);
    return info.isFile() && realFile.startsWith(realDir.endsWith(sep) ? realDir : realDir + sep);
  } catch {
    return false;
  }
}

/** Deletes the copy (a failure just becomes `false`: the send already finished or never started). */
export async function removeSnapshot(path: string): Promise<boolean> {
  try {
    await rm(path, { force: true });
    return true;
  } catch {
    return false;
  }
}
