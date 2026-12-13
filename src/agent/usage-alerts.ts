/**
 * Informational alerts to the owner: an account reached a percentage of its plan window, or the day reached a number
 * of replies. They only warn: nothing here blocks a run, and when an account hits its limit the queue's own behavior
 * (keep the request and resume it) stays as it is.
 *
 * Each alert is sent ONCE, not on every run:
 * - plan usage, per account and window (5 hours, weekly): sent when the measured percentage reaches the threshold; it
 *   is not sent again for that window (the memory holds the window's reset instant) and is armed again when the
 *   percentage falls back under the threshold or the window renews;
 * - replies of the day: sent the first time the count of the owner's local day reaches the threshold; once per day.
 * The memory is a small file in the state directory, so a restart does not repeat an alert already sent. An alert set to
 * `null` (off) sends nothing and keeps no memory.
 */
import { randomBytes } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "../core/agent-ports.js";
import { t } from "../i18n/index.js";
import type { AccountAdvice, AccountAdvisor } from "./backends/account-advisor.js";

export interface AlertThresholds {
  /** Percent of a plan window; `null` = off. */
  planUsagePercent: number | null;
  /** Replies of the day; `null` = off. */
  dailyTurns: number | null;
}

/** The thresholds the assistant runs with, read from its live configuration on every check. */
export function alertThresholdsOf(config: {
  readonly alerts: { readonly planUsagePercent: number | null; readonly dailyTurns: number | null };
}): AlertThresholds {
  return { planUsagePercent: config.alerts.planUsagePercent, dailyTurns: config.alerts.dailyTurns };
}

/** What was already sent: plan alerts by account and window, and the day of the last replies alert. */
export interface AlertMemory {
  plan: Record<string, string>;
  turnsDay: string | null;
}

export interface AlertMemoryStore {
  load(): AlertMemory;
  save(memory: AlertMemory): void;
}

export const ALERT_MEMORY_FILE = "usage-alerts.json";

/** The memory on disk (0600, atomic). A missing or unreadable file is an empty memory: at worst an alert is repeated once. */
export class FileAlertMemory implements AlertMemoryStore {
  private readonly path: string;

  constructor(stateDir: string) {
    this.path = join(stateDir, ALERT_MEMORY_FILE);
  }

  load(): AlertMemory {
    try {
      const raw: unknown = JSON.parse(readFileSync(this.path, "utf8"));
      if (typeof raw !== "object" || raw === null) return { plan: {}, turnsDay: null };
      const { plan, turnsDay } = raw as { plan?: unknown; turnsDay?: unknown };
      const entries =
        typeof plan === "object" && plan !== null
          ? Object.entries(plan).filter((entry): entry is [string, string] => typeof entry[1] === "string")
          : [];
      return { plan: Object.fromEntries(entries), turnsDay: typeof turnsDay === "string" ? turnsDay : null };
    } catch {
      return { plan: {}, turnsDay: null };
    }
  }

  save(memory: AlertMemory): void {
    const temp = `${this.path}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      writeFileSync(temp, `${JSON.stringify(memory)}\n`, { mode: 0o600 });
      renameSync(temp, this.path);
    } catch {
      rmSync(temp, { force: true });
    }
  }
}

export interface UsageAlertsDeps {
  thresholds: () => AlertThresholds;
  advisor?: Pick<AccountAdvisor, "read" | "refresh"> | undefined;
  /** Runs started at or after `since` (the same count as the hourly limit). */
  runsSince(since: number): number;
  clock: Clock;
  /** IANA time zone of the owner for "the day"; `null` = the computer's. */
  timeZone: () => string | null;
  memory: AlertMemoryStore;
  /** Says it to the owner (the same channel as the other notices). */
  announce(text: string): Promise<unknown>;
  logger?: { warn(obj: object, msg?: string): void };
}

/** The owner's local day: its key (`YYYY-MM-DD`) and the epoch ms at which it started. */
export function localDay(now: number, timeZone: string | null): { key: string; startMs: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    ...(timeZone === null ? {} : { timeZone }),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(now));
  const part = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const sinceMidnightMs = ((part("hour") * 60 + part("minute")) * 60 + part("second")) * 1000;
  const key = `${String(part("year")).padStart(4, "0")}-${String(part("month")).padStart(2, "0")}-${String(part("day")).padStart(2, "0")}`;
  // Start of the local day, to the second (a daylight-saving change inside the day shifts this by at most an hour).
  return { key, startMs: now - sinceMidnightMs - (now % 1000) };
}

const WINDOWS = [
  {
    id: "5h",
    percent: (a: AccountAdvice["accounts"][number]) => a.fiveHourPercent,
    resets: (a: AccountAdvice["accounts"][number]) => a.fiveHourResetsAt,
  },
  {
    id: "week",
    percent: (a: AccountAdvice["accounts"][number]) => a.weeklyPercent,
    resets: (a: AccountAdvice["accounts"][number]) => a.weeklyResetsAt,
  },
] as const;

export class UsageAlerts {
  private running: Promise<void> | null = null;

  constructor(private readonly deps: UsageAlertsDeps) {}

  /** Looks at both alerts after a run. Never throws and never blocks the caller. */
  afterRun(): void {
    // One check at a time: runs that end together share the same look.
    this.running ??= this.check()
      .catch((error: unknown) =>
        this.deps.logger?.warn(
          { err: error instanceof Error ? error.message : String(error) },
          "usage alerts check failed",
        ),
      )
      .finally(() => {
        this.running = null;
      });
  }

  /** For tests and the daemon's own sequencing: resolves when the check in progress ends. */
  idle(): Promise<void> {
    return this.running ?? Promise.resolve();
  }

  private async check(): Promise<void> {
    const thresholds = this.deps.thresholds();
    if (thresholds.planUsagePercent === null && thresholds.dailyTurns === null) return;
    const memory = this.deps.memory.load();
    const before = JSON.stringify(memory);
    const next: AlertMemory = { plan: { ...memory.plan }, turnsDay: memory.turnsDay };
    const messages: string[] = [];
    if (thresholds.planUsagePercent !== null) {
      await this.deps.advisor?.refresh();
      messages.push(...this.planAlerts(thresholds.planUsagePercent, next));
    }
    if (thresholds.dailyTurns !== null) {
      const alert = this.turnsAlert(thresholds.dailyTurns, next);
      if (alert !== null) messages.push(alert);
    }
    // The memory is saved BEFORE saying it: a failed delivery loses one alert, a failed save would repeat it on every run.
    if (JSON.stringify(next) !== before) this.deps.memory.save(next);
    for (const text of messages) await this.deps.announce(text);
  }

  private planAlerts(threshold: number, memory: AlertMemory): string[] {
    const advice = this.deps.advisor?.read() ?? null;
    if (advice === null) return [];
    const messages: string[] = [];
    for (const account of advice.accounts) {
      if (!account.measured) continue;
      for (const window of WINDOWS) {
        const key = `${account.id}|${window.id}`;
        const percent = window.percent(account);
        if (percent === null || percent === undefined || percent < threshold) {
          delete memory.plan[key];
          continue;
        }
        const renewal = String(window.resets(account) ?? "none");
        if (memory.plan[key] === renewal) continue;
        memory.plan[key] = renewal;
        messages.push(
          t(window.id === "5h" ? "settings.alerts.planUsage5h" : "settings.alerts.planUsageWeek", {
            account: account.id,
            percent: Math.round(percent),
            threshold,
          }),
        );
      }
    }
    return messages;
  }

  private turnsAlert(threshold: number, memory: AlertMemory): string | null {
    const now = this.deps.clock.now();
    const day = localDay(now, this.deps.timeZone());
    if (memory.turnsDay === day.key) return null;
    const count = this.deps.runsSince(day.startMs);
    if (count < threshold) return null;
    memory.turnsDay = day.key;
    return t("settings.alerts.dailyTurns", { count, threshold });
  }
}
