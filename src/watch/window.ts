/**
 * Active hours of a watch: weekdays and an "HH:MM" to "HH:MM" range in the machine's local time. Outside the window
 * the watch does not call the owner; the burst waits for the start of the next window.
 */
import { WaError } from "../core/types.js";
import { t } from "../i18n/index.js";
import { VOCABULARY, wordsOf } from "../i18n/vocabulary.js";
import type { ActiveWindow } from "./types.js";

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const MINUTE_MS = 60_000;

function minutesOf(hhmm: string): number {
  const m = HHMM.exec(hhmm);
  if (!m) throw new WaError("INVALID_INPUT", `invalid time "${hhmm}" (use HH:MM)`);
  return Number(m[1]) * 60 + Number(m[2]);
}

export function validateWindow(window: ActiveWindow): ActiveWindow {
  const days = [...new Set(window.days)].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort();
  if (days.length === 0) throw new WaError("INVALID_INPUT", "the active window needs at least one weekday");
  const from = minutesOf(window.from);
  const to = minutesOf(window.to);
  if (from >= to) throw new WaError("INVALID_INPUT", "the active window must start before it ends");
  return { days, from: window.from, to: window.to };
}

export function inWindow(window: ActiveWindow | null, at: number): boolean {
  if (window === null) return true;
  const d = new Date(at);
  const minutes = d.getHours() * 60 + d.getMinutes();
  return (
    window.days.includes(d.getDay()) && minutes >= minutesOf(window.from) && minutes < minutesOf(window.to)
  );
}

/** Next instant (>= `at`) inside the window; `at` when already inside. */
export function nextWindowStart(window: ActiveWindow | null, at: number): number {
  if (window === null || inWindow(window, at)) return at;
  const start = minutesOf(window.from);
  for (let offset = 0; offset <= 7; offset++) {
    const day = new Date(at);
    day.setDate(day.getDate() + offset);
    day.setHours(Math.floor(start / 60), start % 60, 0, 0);
    const candidate = day.getTime();
    if (candidate >= at && window.days.includes(day.getDay())) return candidate;
  }
  return at + 24 * 60 * MINUTE_MS;
}

const DAY_IDS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;

function dayName(day: number): string {
  return t(`chat.window.dayNames.${DAY_IDS[day] as (typeof DAY_IDS)[number]}`);
}

/** "Mon to Fri, 08:00 to 20:00" or "any time" (in the current language). */
export function describeWindow(window: ActiveWindow | null): string {
  if (window === null) return t("chat.window.anyTime");
  const days = window.days;
  const contiguous = days.every((d, i) => i === 0 || d === (days[i - 1] as number) + 1);
  const dayText =
    days.length === 7
      ? t("chat.window.everyDay")
      : contiguous && days.length > 2
        ? t("chat.window.daysRange", {
            first: dayName(days[0] as number),
            last: dayName(days.at(-1) as number),
          })
        : days.map(dayName).join(", ");
  return `${dayText}, ${t("chat.window.range", { from: window.from, to: window.to })}`;
}

/** "mon-fri 08:00-20:00" (short form of the CLI and the chat) to a window. `null` = no window. */
export function parseWindow(text: string): ActiveWindow | null {
  const lower = text.trim().toLowerCase();
  if (lower === "" || ALWAYS.has(lower)) return null;
  const m = /^([\p{L},\-0-9]+)\s+(\d{1,2}(?::\d{2})?)\s*-\s*(\d{1,2}(?::\d{2})?)$/u.exec(lower);
  if (!m) throw new WaError("INVALID_INPUT", `invalid window "${text}" (example: "mon-fri 08:00-20:00")`);
  const pad = (v: string) => (v.includes(":") ? v.padStart(5, "0") : `${v.padStart(2, "0")}:00`);
  return validateWindow({
    days: parseDays(m[1] as string),
    from: pad(m[2] as string),
    to: pad(m[3] as string),
  });
}

/** Weekday of a typed name: the first three letters (accents removed) in any supported language, or a digit 0-6. */
const DAY_BY_PREFIX: ReadonlyMap<string, number> = new Map(
  Object.values(VOCABULARY).flatMap((vocabulary) =>
    vocabulary.dayPrefixes.flatMap((prefixes, day) =>
      prefixes.map((prefix) => [stripAccents(prefix), day] as const),
    ),
  ),
);
const ALWAYS: ReadonlySet<string> = new Set(wordsOf((v) => v.alwaysWords));
const EVERY_DAY: ReadonlySet<string> = new Set(wordsOf((v) => v.everyDayWords));
const WEEKDAYS: ReadonlySet<string> = new Set(wordsOf((v) => v.weekdaysWords));

function stripAccents(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "");
}

function dayOf(token: string): number {
  const day =
    DAY_BY_PREFIX.get(stripAccents(token).slice(0, 3)) ?? (/^[0-6]$/.test(token) ? Number(token) : undefined);
  if (day === undefined) throw new WaError("INVALID_INPUT", `unknown weekday "${token}"`);
  return day;
}

function parseDays(text: string): number[] {
  if (EVERY_DAY.has(text)) return [0, 1, 2, 3, 4, 5, 6];
  if (WEEKDAYS.has(text)) return [1, 2, 3, 4, 5];
  const out: number[] = [];
  for (const part of text.split(",")) {
    const [a, b] = part.split("-");
    if (b === undefined) out.push(dayOf(a as string));
    else {
      const from = dayOf(a as string);
      const to = dayOf(b);
      for (let d = from; d !== (to + 1) % 7; d = (d + 1) % 7) out.push(d);
    }
  }
  return out;
}

/**
 * Time of a scheduled summary: "mon-fri 18:00" (or "seg-sex 18:00"), "all 08:30", "fri 17:30", "weekdays 18h", or a ready 5-field cron
 * expression. Returns the cron expression.
 */
export function parseScheduleText(text: string): string {
  const lower = text.trim().toLowerCase();
  if (/^\S+\s+\S+\s+\S+\s+\S+\s+\S+$/.test(lower) && /^[\d*/,\- ]+$/.test(lower)) {
    return lower.replace(/\s+/g, " ");
  }
  const m = /^([\p{L},\-0-9]+)\s+(\d{1,2})(?:(?::|h)(\d{2})?)?$/u.exec(lower);
  if (!m) throw new WaError("INVALID_INPUT", `invalid schedule "${text}" (example: "mon-fri 18:00")`);
  const days = [...new Set(parseDays(m[1] as string))].sort();
  const hour = Number(m[2]);
  const minute = Number(m[3] ?? "0");
  if (hour > 23 || minute > 59) throw new WaError("INVALID_INPUT", `invalid time in "${text}"`);
  const contiguous = days.every((d, i) => i === 0 || d === (days[i - 1] as number) + 1);
  const dow =
    days.length === 7 ? "*" : contiguous && days.length > 2 ? `${days[0]}-${days.at(-1)}` : days.join(",");
  return `${minute} ${hour} * * ${dow}`;
}
