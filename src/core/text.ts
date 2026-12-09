/**
 * Text utilities shared between store and service (pure, dependency-free).
 */

import { t } from "../i18n/index.js";

/** Text without accents, lowercase, whitespace collapsed: the basis of accent-insensitive search and comparison. */
export function normalizeSearchText(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Explicit truncation marker: no text reaches the model or the owner cut off without saying how much was left
 * out and how to read the rest. `shown` and `total` are in characters (code points).
 */
export function truncationMarker(shown: number, total: number, howToReadRest: string): string {
  return t("misc.text.truncationMarker", { shown, total, rest: howToReadRest });
}

/**
 * Cuts so that text plus marker fit in `max` code points and, if it cut, appends the truncation marker on its own
 * line. Short text comes back intact.
 */
export function clipWithMarker(text: string, max: number, howToReadRest: string): string {
  const chars = [...text];
  if (chars.length <= max) return text;
  const reserve = [...truncationMarker(chars.length, chars.length, howToReadRest)].length + 1;
  const head = chars
    .slice(0, Math.max(0, max - reserve))
    .join("")
    .trimEnd();
  return `${head}\n${truncationMarker([...head].length, chars.length, howToReadRest)}`;
}

/** Time zone used to show times to the owner: the one configured in `assistant.timezone`, or the computer's if `null`. */
export function displayTimeZone(configured?: string | null): string {
  return configured ?? (Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
}

const ZONE_FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function zoneFormatter(timeZone: string): Intl.DateTimeFormat {
  let f = ZONE_FORMATTERS.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    ZONE_FORMATTERS.set(timeZone, f);
  }
  return f;
}

/**
 * Date and time in the owner's time zone, in ISO 8601 with the offset (`2026-11-23T00:52:29-03:00`). Without
 * `timeZone` (or `null`) it uses the computer's zone. The prompt used to carry UTC (`...Z`), and the assistant told
 * the owner "report at 03:52" for an event at 00:52. Every output shown to the owner uses this function, with the
 * configured zone.
 */
export function isoLocal(epochMs: number, timeZone?: string | null): string {
  if (timeZone) return isoInTimeZone(epochMs, timeZone);
  const d = new Date(epochMs);
  const pad = (n: number): string => String(Math.trunc(Math.abs(n))).padStart(2, "0");
  const offset = -d.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(offset / 60)}:${pad(offset % 60)}`;
}

function isoInTimeZone(epochMs: number, timeZone: string): string {
  const parts = new Map(
    zoneFormatter(timeZone)
      .formatToParts(new Date(epochMs))
      .map((p) => [p.type, p.value]),
  );
  const field = (type: Intl.DateTimeFormatPartTypes): number => Number(parts.get(type));
  const wallMs = Date.UTC(
    field("year"),
    field("month") - 1,
    field("day"),
    field("hour"),
    field("minute"),
    field("second"),
  );
  const offsetMinutes = Math.round((wallMs - Math.floor(epochMs / 1000) * 1000) / 60_000);
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${parts.get("year")}-${parts.get("month")}-${parts.get("day")}T${parts.get("hour")}:${parts.get("minute")}:${parts.get("second")}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}
