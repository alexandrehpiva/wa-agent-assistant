import { t } from "./pt-BR.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const RELATIVE_LIMIT_DAYS = 30;

const dateTimeFormat = new Intl.DateTimeFormat("pt-BR", {
  day: "2-digit",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
});
const dateFormat = new Intl.DateTimeFormat("pt-BR", { day: "2-digit", month: "short", year: "numeric" });

export function formatRelative(at: number, now: number): string {
  const elapsed = Math.max(0, now - at);
  if (elapsed < MINUTE) return t.time.justNow;
  if (elapsed < HOUR) return t.time.minutesAgo(Math.floor(elapsed / MINUTE));
  if (elapsed < DAY) return t.time.hoursAgo(Math.floor(elapsed / HOUR));
  const days = Math.floor(elapsed / DAY);
  if (days < RELATIVE_LIMIT_DAYS) return t.time.daysAgo(days);
  return dateFormat.format(at);
}

export function formatDateTime(at: number): string {
  return dateTimeFormat.format(at);
}
