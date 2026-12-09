/**
 * Validation of the file path for `sendMedia`: the agent may only send files located inside
 * `policy.mediaRoots`. Uses `realpath` (resolves symlinks) to block escapes through links and `..`.
 */
import { open, realpath, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, sep } from "node:path";
import { WaError } from "../core/types.js";
import { overlapsProtectedDirs } from "../policy/media-roots.js";

const MIME_BY_EXTENSION: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".3gp": "video/3gpp",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg; codecs=opus",
  ".opus": "audio/ogg; codecs=opus",
  ".wav": "audio/wav",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".json": "application/json",
  ".zip": "application/zip",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

export interface ValidatedMedia {
  /** Real path (symlinks resolved), the only one that should be handed to the driver. */
  realPath: string;
  fileName: string;
  sizeBytes: number;
  mimetype: string | undefined;
}

async function realpathOrNull(path: string): Promise<string | null> {
  try {
    return await realpath(path);
  } catch {
    return null;
  }
}

function isInside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root.endsWith(sep) ? root : root + sep);
}

export async function validateMediaPath(
  rawPath: string,
  options: { roots: string[]; maxBytes: number; stateDir: string },
): Promise<ValidatedMedia> {
  if (rawPath.includes("\0")) throw new WaError("INVALID_INPUT", "`path` contains an invalid character.");
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(rawPath)) {
    throw new WaError("INVALID_INPUT", "`path` must be a local file path. URLs are not accepted.");
  }
  const roots: string[] = [];
  const stateReal = (await realpathOrNull(options.stateDir)) ?? options.stateDir;
  for (const root of options.roots) {
    const real = await realpathOrNull(root);
    // Defense in depth: the config already refuses these roots, but the service does not rely on that alone.
    if (real && !overlapsProtectedDirs(real, stateReal)) roots.push(real);
  }
  if (roots.length === 0) {
    throw new WaError(
      "POLICY_DENIED",
      "No usable media root: `policy.mediaRoots` is empty, none of its directories exist, or they cover the wa-agent state directory (not allowed). Ask the owner to create a dedicated directory and add it to policy.mediaRoots.",
      { setting: "policy.mediaRoots" },
    );
  }
  const hint = `Use an absolute path to a regular file inside one of the allowed media roots: ${roots.join(", ")}.`;
  if (!isAbsolute(rawPath)) throw new WaError("INVALID_INPUT", `\`path\` must be absolute. ${hint}`);

  // Same message for "does not exist" and "outside the roots": it must not become an existence oracle.
  const denied = new WaError(
    "INVALID_INPUT",
    `\`path\` is not a readable file inside the allowed media roots. ${hint}`,
  );
  const real = await realpathOrNull(rawPath);
  if (!real || !roots.some((root) => isInside(root, real))) throw denied;
  const info = await stat(real).catch(() => null);
  if (!info?.isFile()) throw denied;
  if (info.size > options.maxBytes) {
    throw new WaError(
      "INVALID_INPUT",
      `File is ${info.size} bytes, above the limit of ${options.maxBytes} bytes (policy.maxMediaBytes).`,
      { sizeBytes: info.size, maxMediaBytes: options.maxBytes },
    );
  }
  return {
    realPath: real,
    fileName: basename(real),
    sizeBytes: info.size,
    mimetype: MIME_BY_EXTENSION[extname(real).toLowerCase()],
  };
}

/** OGG container signature (`OggS`), the first 4 bytes of every `.ogg` file. */
const OGG_MAGIC = Buffer.from("OggS", "ascii");

export interface ValidatedVoiceNote {
  /** Real path (symlinks resolved), the only one that should be handed to the driver. */
  realPath: string;
  fileName: string;
  sizeBytes: number;
}

/**
 * Validation of the file for `sendSelfVoice`. Narrower than `validateMediaPath`: a single root (the TTS temporary
 * folder), a regular `.ogg` file strictly inside it (after `realpath`, which blocks symlinks and `..`) and content
 * that starts with `OggS`. The same message for "does not exist" and "outside the root" (no existence oracle).
 */
export async function validateVoiceNotePath(
  rawPath: string,
  options: { root: string; maxBytes: number },
): Promise<ValidatedVoiceNote> {
  if (typeof rawPath !== "string" || rawPath.includes("\0"))
    throw new WaError("INVALID_INPUT", "`path` contains an invalid character.");
  if (!isAbsolute(rawPath)) throw new WaError("INVALID_INPUT", "`path` must be absolute.");
  if (extname(rawPath).toLowerCase() !== ".ogg")
    throw new WaError("INVALID_INPUT", "Voice replies must be OGG/Opus files (.ogg).");
  const root = await realpathOrNull(options.root);
  const denied = new WaError("INVALID_INPUT", "`path` is not a readable .ogg file inside the TTS folder.");
  if (!root) throw denied;
  const real = await realpathOrNull(rawPath);
  if (!real || real === root || !isInside(root, real)) throw denied;
  if (extname(real).toLowerCase() !== ".ogg") throw denied;
  const info = await stat(real).catch(() => null);
  if (!info?.isFile()) throw denied;
  if (info.size > options.maxBytes) {
    throw new WaError(
      "INVALID_INPUT",
      `Voice note is ${info.size} bytes, above the limit of ${options.maxBytes} bytes.`,
      { sizeBytes: info.size, maxBytes: options.maxBytes },
    );
  }
  const head = Buffer.alloc(OGG_MAGIC.length);
  let read = 0;
  const handle = await open(real, "r").catch(() => null);
  if (!handle) throw denied;
  try {
    read = (await handle.read(head, 0, head.length, 0)).bytesRead;
  } finally {
    await handle.close();
  }
  if (read !== OGG_MAGIC.length || !head.equals(OGG_MAGIC))
    throw new WaError("INVALID_INPUT", "Voice replies must be OGG/Opus files (.ogg).");
  return { realPath: real, fileName: basename(real), sizeBytes: info.size };
}
