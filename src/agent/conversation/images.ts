/**
 * Image downloaded by the daemon -> image block the model sees. The file lives in `<state>/media`, which `claude`
 * cannot read (`Read(~/.wa-agent/**)` rule and sandbox), so the DAEMON reads it and the image goes as base64 in the
 * turn message (`--input-format stream-json`); the model gets no read tool at all.
 */
import { readFile, stat } from "node:fs/promises";
import type { ModelImage } from "../../core/agent-ports.js";
import { t } from "../../i18n/index.js";

/** Image size cap: the API accepts up to 5 MB in base64 (about 3.75 MB of file). */
export const MAX_MODEL_IMAGE_BYTES = 3_750_000;

const BY_MIME: Readonly<Record<string, ModelImage["mediaType"]>> = {
  "image/jpeg": "image/jpeg",
  "image/jpg": "image/jpeg",
  "image/png": "image/png",
  "image/gif": "image/gif",
  "image/webp": "image/webp",
};

/** Type from the first bytes (WhatsApp's `mimetype` is sometimes missing or carries parameters). */
export function sniffImageType(head: Uint8Array): ModelImage["mediaType"] | null {
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg";
  if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return "image/png";
  if (head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46) return "image/gif";
  if (
    head[0] === 0x52 &&
    head[1] === 0x49 &&
    head[2] === 0x46 &&
    head[3] === 0x46 &&
    head[8] === 0x57 &&
    head[9] === 0x45 &&
    head[10] === 0x42 &&
    head[11] === 0x50
  )
    return "image/webp";
  return null;
}

export type LoadedImage = { ok: true; image: ModelImage } | { ok: false; reason: string };

/** Reads the file and returns the block, or the reason (sent to the model) it was not attached. */
export async function loadModelImage(path: string, mimetype: string | null): Promise<LoadedImage> {
  try {
    const info = await stat(path);
    if (!info.isFile()) return { ok: false, reason: t("agentChat.images.fileMissing") };
    if (info.size > MAX_MODEL_IMAGE_BYTES) return { ok: false, reason: t("agentChat.images.tooLarge") };
    const bytes = await readFile(path);
    const declared = BY_MIME[(mimetype ?? "").split(";")[0]?.trim().toLowerCase() ?? ""];
    const mediaType = sniffImageType(bytes.subarray(0, 12)) ?? declared ?? null;
    if (!mediaType) return { ok: false, reason: t("agentChat.images.notModelFormat") };
    return { ok: true, image: { mediaType, data: bytes.toString("base64") } };
  } catch {
    return { ok: false, reason: t("agentChat.images.cannotRead") };
  }
}
