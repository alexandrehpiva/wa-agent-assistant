/**
 * Shared scheduler: a 5-field cron expression evaluated in an IANA time zone, and a single timer armed for the
 * next due time, with a ceiling (the timer's owner re-evaluates at least at that cadence, so an adjusted clock or
 * a sleeping machine never leaves a due time missed for long). Watches use both; routines should use the same.
 *
 * Fields: minute (0-59), hour (0-23), day of month (1-31), month (1-12), day of week (0-6, Sunday = 0; 7 is also
 * Sunday). Accepts `*`, lists `1,3`, ranges `1-5` and steps `*\/15` or `8-18/2`. As in classic cron, when both
 * day of month AND day of week are restricted, matching either one is enough.
 */
import type { Clock } from "./agent-ports.js";
import { WaError } from "./types.js";

export interface CronSpec {
  minutes: ReadonlySet<number>;
  hours: ReadonlySet<number>;
  daysOfMonth: ReadonlySet<number>;
  months: ReadonlySet<number>;
  daysOfWeek: ReadonlySet<number>;
  domRestricted: boolean;
  dowRestricted: boolean;
}

const FIELDS = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "day of week", min: 0, max: 7 },
] as const;

function parseField(text: string, field: (typeof FIELDS)[number]): Set<number> {
  const out = new Set<number>();
  for (const part of text.split(",")) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new WaError("INVALID_INPUT", `invalid cron ${field.name}: "${part}"`);
    const step = m[4] === undefined ? 1 : Number(m[4]);
    let from: number = field.min;
    let to: number = field.max;
    if (m[1] !== "*") {
      from = Number(m[2]);
      to = m[3] === undefined ? (m[4] === undefined ? from : field.max) : Number(m[3]);
    }
    if (step < 1 || from < field.min || to > field.max || from > to) {
      throw new WaError("INVALID_INPUT", `cron ${field.name} out of range: "${part}"`);
    }
    for (let v = from; v <= to; v += step) out.add(v);
  }
  return out;
}

export function parseCron(expression: string): CronSpec {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) throw new WaError("INVALID_INPUT", "a cron expression has 5 fields");
  const [mi, h, dom, mo, dow] = parts.map((p, i) => parseField(p, FIELDS[i] as (typeof FIELDS)[number])) as [
    Set<number>,
    Set<number>,
    Set<number>,
    Set<number>,
    Set<number>,
  ];
  if (dow.has(7)) {
    dow.delete(7);
    dow.add(0);
  }
  return {
    minutes: mi,
    hours: h,
    daysOfMonth: dom,
    months: mo,
    daysOfWeek: dow,
    domRestricted: parts[2] !== "*",
    dowRestricted: parts[4] !== "*",
  };
}

/** The system time zone (the owner's computer), used when the expression names no other. */
export function systemTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

const FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = FORMATTERS.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      weekday: "short",
    });
    FORMATTERS.set(timeZone, f);
  }
  return f;
}

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
}

export function localParts(ms: number, timeZone: string): LocalParts {
  const parts: Record<string, string> = {};
  for (const p of formatter(timeZone).formatToParts(new Date(ms))) parts[p.type] = p.value;
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    weekday: WEEKDAYS[parts.weekday ?? "Sun"] ?? 0,
  };
}

export function validTimeZone(timeZone: string): boolean {
  try {
    formatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

function dayMatches(spec: CronSpec, p: LocalParts): boolean {
  const dom = spec.daysOfMonth.has(p.day);
  const dow = spec.daysOfWeek.has(p.weekday);
  if (spec.domRestricted && spec.dowRestricted) return dom || dow;
  return dom && dow;
}

const MINUTE_MS = 60_000;
/** Searches at most a little over a year ahead (an impossible expression, such as February 31, returns null). */
const HORIZON_MS = 400 * 24 * 60 * MINUTE_MS;

/**
 * The first instant (start of a minute) strictly after `after` that matches the expression in the given zone.
 * Skips whole days and hours that do not match, so it costs a few hundred steps even for weekly rules.
 */
export function nextCronTime(
  spec: CronSpec,
  after: number,
  timeZone: string = systemTimeZone(),
): number | null {
  let t = Math.floor(after / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  const limit = after + HORIZON_MS;
  while (t <= limit) {
    const p = localParts(t, timeZone);
    if (!spec.months.has(p.month) || !dayMatches(spec, p)) {
      // Jumps to the start of the next local day (the zone may have changed hour: recomputed in the loop).
      t += ((23 - p.hour) * 60 + (60 - p.minute)) * MINUTE_MS;
      continue;
    }
    if (!spec.hours.has(p.hour)) {
      t += (60 - p.minute) * MINUTE_MS;
      continue;
    }
    if (!spec.minutes.has(p.minute)) {
      t += MINUTE_MS;
      continue;
    }
    return t;
  }
  return null;
}

/**
 * A timer for the nearest due time, with a ceiling. `arm(at)` replaces the previous one; `at = null` disarms.
 */
export class DueTimer {
  private cancel: (() => void) | null = null;

  constructor(
    private readonly clock: Clock,
    private readonly maxDelayMs: number,
    private readonly onDue: () => void,
  ) {}

  arm(at: number | null): void {
    this.disarm();
    if (at === null) return;
    const delay = Math.min(Math.max(0, at - this.clock.now()), this.maxDelayMs);
    this.cancel = this.clock.setTimer(() => {
      this.cancel = null;
      this.onDue();
    }, delay);
  }

  disarm(): void {
    this.cancel?.();
    this.cancel = null;
  }
}
