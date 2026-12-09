/** Command-line argument conversions (time, duration, integers, media kind). */
import { extname } from "node:path";
import type { MediaKind } from "../core/api.js";
import { t } from "../i18n/index.js";
import { UsageError } from "./context.js";

const UNIT_MS: Record<string, number> = {
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 7 * 86_400_000,
};

/** Accepts epoch ms, an ISO date or a relative time ("30m", "2h", "3d" = that long ago). */
export function parseTime(text: string, now: number, flag: string): number {
  const relative = /^(\d+)([smhdw])$/.exec(text.trim());
  if (relative) return now - Number(relative[1]) * (UNIT_MS[relative[2] ?? "s"] ?? 0);
  if (/^\d{10,}$/.test(text.trim())) return Number(text);
  const parsed = Date.parse(text);
  if (Number.isNaN(parsed)) {
    throw new UsageError(t("cliCore.parse.invalidValue", { flag, text }), t("cliCore.parse.isoHint"));
  }
  return parsed;
}

/** "30m", "8h", "1d", "1w" or "forever" (one year, the maximum the schema accepts). */
export function parseDuration(text: string, flag: string): number {
  if (text === "forever") return 365 * 86_400_000;
  const match = /^(\d+)([mhdw])$/.exec(text.trim());
  if (!match)
    throw new UsageError(t("cliCore.parse.invalidDuration", { flag, text }), t("cliCore.parse.durationHint"));
  return Number(match[1]) * (UNIT_MS[match[2] ?? "m"] ?? 0);
}

export function parsePositiveInt(text: string, flag: string): number {
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1)
    throw new UsageError(t("cliCore.parse.positiveInt", { flag, text }));
  return value;
}

export function parseNonNegativeInt(text: string, flag: string): number {
  const value = Number(text);
  if (text.trim() === "" || !Number.isInteger(value) || value < 0) {
    throw new UsageError(t("cliCore.parse.nonNegativeInt", { flag, text }));
  }
  return value;
}

export function parseFloatStrict(text: string, name: string): number {
  const value = Number(text);
  if (text.trim() === "" || Number.isNaN(value))
    throw new UsageError(t("cliCore.parse.mustBeNumber", { name, text }));
  return value;
}

const MEDIA_BY_EXTENSION: Record<string, MediaKind> = {
  ".jpg": "image",
  ".jpeg": "image",
  ".png": "image",
  ".webp": "image",
  ".gif": "image",
  ".mp4": "video",
  ".mov": "video",
  ".mkv": "video",
  ".mp3": "audio",
  ".m4a": "audio",
  ".wav": "audio",
  ".ogg": "audio",
  ".opus": "audio",
};

export const MEDIA_KINDS: readonly MediaKind[] = ["image", "video", "audio", "voice", "document", "sticker"];

export function inferMediaKind(path: string): MediaKind {
  return MEDIA_BY_EXTENSION[extname(path).toLowerCase()] ?? "document";
}
