/**
 * An owner's image sent along with a message to a session. The inbox stays text-only (signed envelope); the daemon
 * copies the image to a private directory outside the daemon state (daemon runs do not read `~/.wa-agent`) and the
 * path, with the sha256 of the bytes, goes in a DAEMON context block signed together with the message. Only media from
 * the owner's own message in their own chat (the caller checks); nothing from third parties.
 */
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { t } from "../i18n/index.js";
import { MAX_CONTEXT_CHARS } from "./envelope.js";

/** Directory of the copies, per session: `~/.wa-attachments/<session>` (0700), files 0600. */
export const ATTACHMENTS_DIRNAME = ".wa-attachments";

const EXT_BY_MIME: Readonly<Record<string, string>> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/heic": "heic",
};

export interface SavedAttachment {
  path: string;
  sha256: string;
  bytes: number;
}

/** Copies the media into the session directory. `null` when the type is not a known image or the copy fails. */
export function saveOwnerImage(input: {
  home: string;
  sessionId: string;
  messageId: string;
  sourcePath: string;
  mime: string | null;
  now: number;
}): SavedAttachment | null {
  const ext = EXT_BY_MIME[(input.mime ?? "").toLowerCase().split(";")[0]?.trim() ?? ""];
  if (!ext) return null;
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(input.sessionId) || !/^[A-Za-z0-9]{1,128}$/.test(input.messageId))
    return null;
  try {
    const st = lstatSync(input.sourcePath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const root = join(input.home, ATTACHMENTS_DIRNAME);
    const dir = join(root, input.sessionId.toLowerCase());
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(root, 0o700);
    chmodSync(dir, 0o700);
    const path = join(dir, `${input.now}-${input.messageId}.${ext}`);
    copyFileSync(input.sourcePath, path);
    chmodSync(path, 0o600);
    const bytes = readFileSync(path);
    return { path, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length };
  } catch {
    return null;
  }
}

/** Text of the daemon block: the attachments first (whole) and, if it fits, the notice that was already going along. */
export function attachmentsContextText(saved: readonly SavedAttachment[], previous: string | null): string {
  const lines = saved.map((a, i) => {
    const ref = `${a.path} (sha256 ${a.sha256.slice(0, 12)}, ${Math.ceil(a.bytes / 1024)} KB)`;
    return saved.length > 1 ? t("inboxUnlock.attachments.lineOfMany", { number: i + 1, ref }) : ref;
  });
  const linesText = lines.join("; ");
  const head =
    saved.length > 1
      ? t("inboxUnlock.attachments.headMany", { count: saved.length, lines: linesText })
      : t("inboxUnlock.attachments.headOne", { lines: linesText });
  if (!previous) return [...head].slice(0, MAX_CONTEXT_CHARS).join("");
  const room = MAX_CONTEXT_CHARS - [...head].length - 1;
  if (room < 80) return [...head].slice(0, MAX_CONTEXT_CHARS).join("");
  const prev = [...previous];
  return `${head} ${prev.length <= room ? previous : `${prev.slice(0, room - 1).join("")}…`}`;
}
