/**
 * Session notification attachments: a photo, screenshot or file that a session sends to the owner's OWN chat along
 * with `wa notify` / `wa_agent_notify`. Validation is structural (never by natural-language text): a regular file
 * that is not a symlink, within the size ceiling, outside obviously sensitive folders, typed by content (image) or
 * by extension (document). After accepting the notification, the daemon COPIES the file to `<stateDir>/outbox`
 * with mode 0600 and only the copy is sent. Nothing here logs content: only type and size go to the audit.
 */
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, lstat, mkdir, open, realpath, rm } from "node:fs/promises";
import { basename, extname, isAbsolute, join, sep } from "node:path";
import { stripUnsafeChars } from "./text.js";

/** Maximum number of attachments per notice. */
export const MAX_NOTIFY_ATTACHMENTS = 5;
/** Maximum length of an attachment path (characters). */
export const MAX_ATTACHMENT_PATH_CHARS = 4096;

export const ATTACHMENT_KINDS = ["image", "document"] as const;
export type AttachmentKind = (typeof ATTACHMENT_KINDS)[number];

/** Stable attachment refusal reasons (the clear user message comes in `detail`). */
export const ATTACHMENT_FAILURES = [
  "unavailable",
  "too_many",
  "not_absolute",
  "not_found",
  "symlink",
  "not_regular_file",
  "too_large",
  "empty_file",
  "sensitive_path",
  "unreadable",
] as const;
export type AttachmentFailure = (typeof ATTACHMENT_FAILURES)[number];

/** Attachment that passed inspection (still at its source location). */
export interface InspectedAttachment {
  /** Real path of the source file. Never goes to a log or the audit. */
  sourcePath: string;
  /** Name to show the owner, on one line and without control characters. */
  displayName: string;
  kind: AttachmentKind;
  mimetype: string;
  /** Extension (with the dot) of the outbox copy. */
  extension: string;
  sizeBytes: number;
  sha256: string;
  dev: number;
  ino: number;
}

/** Attachment already copied to the outbox (0600), ready to send. */
export interface StagedAttachment {
  stagedPath: string;
  displayName: string;
  kind: AttachmentKind;
  mimetype: string;
  sizeBytes: number;
}

export type InspectResult =
  | { ok: true; items: InspectedAttachment[] }
  | { ok: false; reason: AttachmentFailure; detail: string };

/** Daemon port: inspect before accepting the notice, copy only after every check has passed. */
export interface AttachmentStager {
  inspect(paths: readonly string[]): Promise<InspectResult>;
  stage(items: readonly InspectedAttachment[]): Promise<StagedAttachment[]>;
  /** Deletes the copies (after sending or on failure). Best effort. */
  discard(items: readonly StagedAttachment[]): Promise<void>;
}

export interface AttachmentStagerOptions {
  /** Daemon state directory (`~/.wa-agent`). */
  stateDir: string;
  /** User home (base of the sensitive folders). */
  home: string;
  /** Byte ceiling per file: the same `policy.maxMediaBytes` the rest of wa uses for media. */
  maxBytes: () => number | Promise<number>;
}

const IMAGE_EXTENSION: Readonly<Record<string, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

const DOCUMENT_MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
  ".html": "text/html",
  ".zip": "application/zip",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".mp4": "video/mp4",
  ".mp3": "audio/mpeg",
};
const GENERIC_MIME = "application/octet-stream";
const SAFE_EXTENSION = /^\.[a-z0-9]{1,8}$/;

/** Image type from the leading bytes (the declared extension is not enough). */
export function sniffImageMime(head: Uint8Array): string | null {
  const b = Buffer.from(head);
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (
    b.length >= 6 &&
    (b.subarray(0, 6).toString("latin1") === "GIF87a" || b.subarray(0, 6).toString("latin1") === "GIF89a")
  )
    return "image/gif";
  if (
    b.length >= 12 &&
    b.subarray(0, 4).toString("latin1") === "RIFF" &&
    b.subarray(8, 12).toString("latin1") === "WEBP"
  )
    return "image/webp";
  return null;
}

/** User folders an attachment may never come from (keys, wa and agent-vault secrets, keychains). */
const SENSITIVE_HOME_DIRS = [".ssh", ".gnupg", ".aws", join("Library", "Keychains")] as const;
const SENSITIVE_EXTENSIONS = [".keychain", ".keychain-db"] as const;
const VAULT_DIR_PREFIX = ".agent-vault";

function isInside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root.endsWith(sep) ? root : root + sep);
}

/** Refusal message for a sensitive path (does not echo the full path beyond the requested name). */
function sensitiveReason(real: string, home: string, stateDir: string): string | null {
  const outbox = join(stateDir, "outbox");
  if (isInside(outbox, real) && real !== outbox) return null;
  if (isInside(stateDir, real)) return "the wa-agent state folder (only its outbox folder is allowed)";
  for (const dir of SENSITIVE_HOME_DIRS) {
    if (isInside(join(home, dir), real)) return `a protected folder (~/${dir.split(sep).join("/")})`;
  }
  if (isInside(home, real)) {
    const first = real.slice(home.length + 1).split(sep)[0] ?? "";
    if (first.startsWith(VAULT_DIR_PREFIX)) return "the agent password vault folder (~/.agent-vault)";
    if (first === ".wa-agent") return "the wa-agent state folder (only its outbox folder is allowed)";
  }
  if ((SENSITIVE_EXTENSIONS as readonly string[]).includes(extname(real).toLowerCase())) {
    return "a keychain file";
  }
  return null;
}

async function realpathOr(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return path;
  }
}

async function readHeadAndHash(
  handle: FileHandle,
  size: number,
): Promise<{ head: Buffer; sha256: string; bytes: number }> {
  const hash = createHash("sha256");
  const head = Buffer.alloc(16);
  let headFilled = 0;
  const chunk = Buffer.alloc(64 * 1024);
  let position = 0;
  for (;;) {
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
    if (bytesRead === 0) break;
    if (headFilled < head.length) {
      const take = Math.min(head.length - headFilled, bytesRead);
      chunk.copy(head, headFilled, 0, take);
      headFilled += take;
    }
    hash.update(chunk.subarray(0, bytesRead));
    position += bytesRead;
    if (position > size) break;
  }
  return { head: head.subarray(0, headFilled), sha256: hash.digest("hex"), bytes: position };
}

export function createAttachmentStager(options: AttachmentStagerOptions): AttachmentStager {
  const outboxDir = join(options.stateDir, "outbox");

  async function inspectOne(
    rawPath: string,
  ): Promise<{ ok: true; item: InspectedAttachment } | Extract<InspectResult, { ok: false }>> {
    const fail = (reason: AttachmentFailure, detail: string) => ({ ok: false as const, reason, detail });
    const label = stripUnsafeChars(basename(rawPath)).slice(0, 80) || "file";
    if (rawPath.includes("\0") || !isAbsolute(rawPath)) {
      return fail("not_absolute", `Attachment "${label}": use an absolute path to a file.`);
    }
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(rawPath);
    } catch {
      return fail("not_found", `Attachment "${label}": the file does not exist or cannot be read.`);
    }
    if (info.isSymbolicLink()) {
      return fail("symlink", `Attachment "${label}": symbolic links are not accepted; pass the real file.`);
    }
    if (!info.isFile()) {
      return fail(
        "not_regular_file",
        `Attachment "${label}": it is not a regular file (folders and devices are not accepted).`,
      );
    }
    // Sensitive folder by real path (resolves links in parent folders); the file itself is already not a link.
    const real = join(await realpathOr(join(rawPath, "..")), basename(rawPath));
    const stateReal = await realpathOr(options.stateDir);
    const homeReal = await realpathOr(options.home);
    const blocked = sensitiveReason(real, homeReal, stateReal);
    if (blocked) {
      return fail("sensitive_path", `Attachment "${label}" refused: it is inside ${blocked}.`);
    }
    const limit = await options.maxBytes();
    if (info.size > limit) {
      return fail(
        "too_large",
        `Attachment "${label}" is ${info.size} bytes, above the media limit of ${limit} bytes (policy.maxMediaBytes).`,
      );
    }
    if (info.size === 0) return fail("empty_file", `Attachment "${label}" is empty.`);
    let handle: FileHandle | null = null;
    try {
      handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW);
      const opened = await handle.stat();
      if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino) {
        return fail("unreadable", `Attachment "${label}" changed while being read; try again.`);
      }
      if (opened.size > limit) {
        return fail(
          "too_large",
          `Attachment "${label}" is ${opened.size} bytes, above the media limit of ${limit} bytes (policy.maxMediaBytes).`,
        );
      }
      const { head, sha256, bytes } = await readHeadAndHash(handle, limit);
      if (bytes > limit) {
        return fail(
          "too_large",
          `Attachment "${label}" is above the media limit of ${limit} bytes (policy.maxMediaBytes).`,
        );
      }
      const imageMime = sniffImageMime(head);
      const ext = extname(real).toLowerCase();
      const kind: AttachmentKind = imageMime ? "image" : "document";
      const mimetype = imageMime ?? DOCUMENT_MIME_BY_EXTENSION[ext] ?? GENERIC_MIME;
      const extension = imageMime
        ? (IMAGE_EXTENSION[imageMime] ?? ".bin")
        : SAFE_EXTENSION.test(ext)
          ? ext
          : ".bin";
      return {
        ok: true,
        item: {
          sourcePath: real,
          displayName: label,
          kind,
          mimetype,
          extension,
          sizeBytes: opened.size,
          sha256,
          dev: opened.dev,
          ino: opened.ino,
        },
      };
    } catch {
      return fail("unreadable", `Attachment "${label}": the file cannot be read.`);
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  return {
    async inspect(paths) {
      if (paths.length > MAX_NOTIFY_ATTACHMENTS) {
        return {
          ok: false,
          reason: "too_many",
          detail: `At most ${MAX_NOTIFY_ATTACHMENTS} attachments per notification.`,
        };
      }
      const items: InspectedAttachment[] = [];
      for (const path of paths) {
        const one = await inspectOne(path);
        if (!one.ok) return one;
        items.push(one.item);
      }
      return { ok: true, items };
    },

    async stage(items) {
      await mkdir(outboxDir, { recursive: true, mode: 0o700 });
      const staged: StagedAttachment[] = [];
      const created: string[] = [];
      try {
        for (const item of items) {
          const target = join(outboxDir, `notify-${randomUUID()}${item.extension}`);
          created.push(target);
          const source = await open(item.sourcePath, constants.O_RDONLY | constants.O_NOFOLLOW);
          try {
            const now = await source.stat();
            // A file swapped after the check (different inode or size) is not copied.
            if (!now.isFile() || now.dev !== item.dev || now.ino !== item.ino) {
              throw new Error("attachment changed");
            }
            const out = await open(
              target,
              constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
              0o600,
            );
            try {
              const hash = createHash("sha256");
              const chunk = Buffer.alloc(64 * 1024);
              let position = 0;
              for (;;) {
                const { bytesRead } = await source.read(chunk, 0, chunk.length, position);
                if (bytesRead === 0) break;
                hash.update(chunk.subarray(0, bytesRead));
                await out.write(chunk, 0, bytesRead);
                position += bytesRead;
              }
              if (hash.digest("hex") !== item.sha256) throw new Error("attachment changed");
            } finally {
              await out.close();
            }
          } finally {
            await source.close();
          }
          staged.push({
            stagedPath: target,
            displayName: item.displayName,
            kind: item.kind,
            mimetype: item.mimetype,
            sizeBytes: item.sizeBytes,
          });
        }
      } catch (error) {
        await Promise.all(created.map((path) => rm(path, { force: true }).catch(() => undefined)));
        throw error;
      }
      return staged;
    },

    async discard(items) {
      await Promise.all(items.map((s) => rm(s.stagedPath, { force: true }).catch(() => undefined)));
    },
  };
}
