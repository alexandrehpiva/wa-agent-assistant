/**
 * MIME types and extensions for media. Deliberately minimal table (no new dependencies).
 */
import { createHash } from "node:crypto";
import type { MediaKind } from "../core/api.js";

const MIME_BY_EXT: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  mp4: "video/mp4",
  mov: "video/quicktime",
  mkv: "video/x-matroska",
  webm: "video/webm",
  "3gp": "video/3gpp",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  ogg: "audio/ogg",
  opus: "audio/ogg",
  wav: "audio/wav",
  pdf: "application/pdf",
  txt: "text/plain",
  csv: "text/csv",
  json: "application/json",
  zip: "application/zip",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

/** Mimetype WhatsApp expects for a voice note (PTT). There is no audio conversion: the file must be OGG/Opus. */
export const VOICE_NOTE_MIMETYPE = "audio/ogg; codecs=opus";

const FALLBACK_BY_KIND: Record<MediaKind, string> = {
  image: "image/jpeg",
  video: "video/mp4",
  audio: "audio/mpeg",
  voice: VOICE_NOTE_MIMETYPE,
  document: "application/octet-stream",
  sticker: "image/webp",
};

function extensionOf(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  return dot < 0 ? "" : fileName.slice(dot + 1).toLowerCase();
}

/** Picks the mimetype: explicit override, then the file extension, then a default per kind. */
export function resolveMimetype(kind: MediaKind, fileName: string, override?: string): string {
  if (kind === "voice") return VOICE_NOTE_MIMETYPE;
  if (override) return override;
  return MIME_BY_EXT[extensionOf(fileName)] ?? FALLBACK_BY_KIND[kind];
}

/** Extension (without dot) for saving downloaded media. Only returns `[a-z0-9]{1,8}`. */
export function extensionForDownload(mimetype: string | null, fileName: string | null): string {
  if (fileName) {
    const ext = extensionOf(fileName);
    if (/^[a-z0-9]{1,8}$/.test(ext)) return ext;
  }
  const base = (mimetype ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  for (const [ext, mime] of Object.entries(MIME_BY_EXT)) {
    if (mime === base && ext !== "jpeg" && ext !== "opus") return ext;
  }
  return "bin";
}

/** Safe file name for downloaded media: `<chat-hash>-<id>.<ext>` (only `[A-Za-z0-9_-]` and the extension). */
export function buildMediaFileName(
  chatJid: string,
  messageId: string,
  mimetype: string | null,
  fileName: string | null,
): string {
  const chatHash = createHash("sha256").update(chatJid).digest("hex").slice(0, 10);
  const safeId = messageId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
  return `${chatHash}-${safeId}.${extensionForDownload(mimetype, fileName)}`;
}

/** How many values a voice note waveform carries on WhatsApp. */
export const VOICE_WAVEFORM_MAX_POINTS = 64;

/**
 * Extra voice-note fields for Baileys (`seconds` and `waveform` in the `audio` content with `ptt`).
 * Only forwards what is valid: a finite positive duration (rounded, at least 1 s, since the protocol field is an
 * integer) and a waveform of 1 to 64 values, each clamped to 0..100. An invalid value is omitted (Baileys then
 * tries to compute it itself or leaves the wave flat), never a send error.
 */
export function voiceNoteExtras(media: { seconds?: number; waveform?: Uint8Array }): {
  seconds?: number;
  waveform?: Uint8Array;
} {
  const out: { seconds?: number; waveform?: Uint8Array } = {};
  if (typeof media.seconds === "number" && Number.isFinite(media.seconds) && media.seconds > 0) {
    out.seconds = Math.max(1, Math.round(media.seconds));
  }
  const wave = media.waveform;
  if (wave instanceof Uint8Array && wave.length > 0 && wave.length <= VOICE_WAVEFORM_MAX_POINTS) {
    out.waveform = Uint8Array.from(wave, (v) => Math.min(100, v));
  }
  return out;
}
