/**
 * Active hours of a watch: weekdays and an "HH:MM" to "HH:MM" range in the machine's local time. Outside the window
 * the watch does not call the owner; the burst waits for the start of the next window.
 */
import { WaError } from "../core/types.js";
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

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** "Mon to Fri, 08:00 to 20:00" or "any time". */
export function describeWindow(window: ActiveWindow | null): string {
  if (window === null) return "any time";
  const days = window.days;
  const contiguous = days.every((d, i) => i === 0 || d === (days[i - 1] as number) + 1);
  const dayText =
    days.length === 7
      ? "every day"
      : contiguous && days.length > 2
        ? `${DAY_NAMES[days[0] as number]} to ${DAY_NAMES[days.at(-1) as number]}`
        : days.map((d) => DAY_NAMES[d]).join(", ");
  return `${dayText}, ${window.from} to ${window.to}`;
}

/** "mon-fri 08:00-20:00" (short form of the CLI and the chat) to a window. `null` = no window. */
export function parseWindow(text: string): ActiveWindow | null {
  const t = text.trim().toLowerCase();
  if (t === "" || t === "always") return null;
  const m = /^([a-z,\-0-9]+)\s+(\d{1,2}(?::\d{2})?)\s*-\s*(\d{1,2}(?::\d{2})?)$/.exec(t);
  if (!m) throw new WaError("INVALID_INPUT", `invalid window "${text}" (example: "mon-fri 08:00-20:00")`);
  const pad = (v: string) => (v.includes(":") ? v.padStart(5, "0") : `${v.padStart(2, "0")}:00`);
  return validateWindow({
    days: parseDays(m[1] as string),
    from: pad(m[2] as string),
    to: pad(m[3] as string),
  });
}

const DAY_KEYS: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

function dayOf(token: string): number {
  const day = DAY_KEYS[token.slice(0, 3)] ?? (/^[0-6]$/.test(token) ? Number(token) : undefined);
  if (day === undefined) throw new WaError("INVALID_INPUT", `unknown weekday "${token}"`);
  return day;
}

function parseDays(text: string): number[] {
  if (text === "all" || text === "daily") return [0, 1, 2, 3, 4, 5, 6];
  if (text === "weekdays") return [1, 2, 3, 4, 5];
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
 * Time of a scheduled summary: "mon-fri 18:00", "all 08:30", "fri 17:30", "weekdays 18h", or a ready 5-field cron
 * expression. Returns the cron expression.
 */
export function parseScheduleText(text: string): string {
  const t = text.trim().toLowerCase();
  if (/^\S+\s+\S+\s+\S+\s+\S+\s+\S+$/.test(t) && /^[\d*/,\- ]+$/.test(t)) return t.replace(/\s+/g, " ");
  const m = /^([a-z,\-0-9]+)\s+(\d{1,2})(?:(?::|h)(\d{2})?)?$/.exec(t);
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
