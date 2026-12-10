/**
 * Watchdog for the WhatsApp connection. WhatsApp can start refusing (405) the WhatsApp Web version the driver
 * cached when it connected; without a watchdog the daemon stays alive retrying forever, with no WhatsApp and
 * nobody noticing. Restarting the process fixes it in seconds.
 *
 * Rules:
 * - Down = state `connecting` or `reconnecting` (the driver is still trying). States that need the owner
 *   (`logged_out`, `awaiting_login`) and stop states (`stopped`: another device took over, forbidden, etc.) only
 *   notify: restarting would not help and, with another device, would become a fight over the session.
 * - macOS notification after `notifyAfterMs` offline, repeated every `renotifyEveryMs`, and one notice when it
 *   is back. WhatsApp is exactly the channel that went down, so the notice goes through Notification Center.
 * - Process restart after `restartAfterMs` down: launchd (KeepAlive with SuccessfulExit=false) starts a new
 *   process, with clean state and a freshly fetched version.
 */
import type { ConnectionState } from "../core/types.js";
import { t } from "../i18n/index.js";

export interface WatchdogOptions {
  notifyAfterMs: number;
  renotifyEveryMs: number;
  restartAfterMs: number;
}

export const DEFAULT_WATCHDOG: WatchdogOptions = {
  notifyAfterMs: 3 * 60_000,
  renotifyEveryMs: 60 * 60_000,
  restartAfterMs: 10 * 60_000,
};

export const WATCHDOG_TICK_MS = 30_000;
/** Cap on the interval between consecutive restarts (the wait doubles on each restart with no connection in between). */
export const RESTART_AFTER_CAP_MS = 60 * 60_000;
/** State inherited from a previous process only counts if it is this recent. */
export const CARRY_MAX_AGE_MS = 2 * 60 * 60_000;

/** What passes from one process to the next (written to disk by the daemon). */
export interface WatchdogCarry {
  downSince: number;
  lastNotifiedAt: number | null;
  restarts: number;
  savedAt: number;
}

/** Reads the saved state; `null` if invalid or too old. */
export function parseWatchdogCarry(raw: unknown, now: number): WatchdogCarry | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  if (!num(r.downSince) || !num(r.restarts) || !num(r.savedAt)) return null;
  if (r.lastNotifiedAt !== null && !num(r.lastNotifiedAt)) return null;
  if (now - r.savedAt > CARRY_MAX_AGE_MS || r.downSince > now) return null;
  return {
    downSince: r.downSince,
    lastNotifiedAt: (r.lastNotifiedAt as number | null) ?? null,
    restarts: Math.max(0, Math.floor(r.restarts)),
    savedAt: r.savedAt,
  };
}

export type WatchdogAction =
  | { kind: "notify_down"; downForMs: number; state: ConnectionState; reason: string | undefined }
  | { kind: "notify_up"; downForMs: number }
  | { kind: "restart"; downForMs: number; reason: string | undefined };

const RETRYING: ReadonlySet<ConnectionState> = new Set<ConnectionState>(["connecting", "reconnecting"]);

export class ConnectionWatchdog {
  private downSince: number | null;
  private lastNotifiedAt: number | null;
  private restarts: number;
  private restartRequested = false;

  /**
   * `startedAt`: the process starts without a connection; it counts as down since startup. `carry`: what the
   * previous process left behind (an outage that continues), so the notice is not repeated and it does not
   * restart every 10 minutes.
   */
  constructor(
    private readonly options: WatchdogOptions,
    startedAt: number,
    carry: WatchdogCarry | null = null,
  ) {
    this.downSince = carry?.downSince ?? startedAt;
    this.lastNotifiedAt = carry?.lastNotifiedAt ?? null;
    this.restarts = carry?.restarts ?? 0;
    this.restartedAt = carry ? startedAt : null;
  }

  /** Start of this process, when it came from a restart after an outage (the wait counts from here). */
  private readonly restartedAt: number | null;

  /** Wait before restarting: doubles on each consecutive restart, with a cap. */
  restartAfterMs(): number {
    return Math.min(this.options.restartAfterMs * 2 ** this.restarts, RESTART_AFTER_CAP_MS);
  }

  /** What to write to disk for the next process (or `null`: connected, nothing to inherit). */
  carry(now: number): WatchdogCarry | null {
    if (this.downSince === null) return null;
    return {
      downSince: this.downSince,
      lastNotifiedAt: this.lastNotifiedAt,
      restarts: this.restarts + (this.restartRequested ? 1 : 0),
      savedAt: now,
    };
  }

  /** Called on every tick with the current state. Returns what to do now (possibly nothing). */
  tick(state: ConnectionState, reason: string | undefined, now: number): WatchdogAction[] {
    if (state === "connected") {
      const actions: WatchdogAction[] = [];
      if (this.downSince !== null && this.lastNotifiedAt !== null) {
        actions.push({ kind: "notify_up", downForMs: now - this.downSince });
      }
      this.downSince = null;
      this.lastNotifiedAt = null;
      this.restarts = 0;
      return actions;
    }
    this.downSince ??= now;
    const downForMs = now - this.downSince;
    const actions: WatchdogAction[] = [];
    const due =
      this.lastNotifiedAt === null
        ? downForMs >= this.options.notifyAfterMs
        : now - this.lastNotifiedAt >= this.options.renotifyEveryMs;
    if (due) {
      this.lastNotifiedAt = now;
      actions.push({ kind: "notify_down", downForMs, state, reason });
    }
    const waitedHere = now - (this.restartedAt ?? this.downSince);
    if (RETRYING.has(state) && waitedHere >= this.restartAfterMs() && !this.restartRequested) {
      this.restartRequested = true;
      actions.push({ kind: "restart", downForMs, reason });
    }
    return actions;
  }
}

function minutes(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60_000));
  if (m < 60) return t("daemon.connectionWatchdog.duration.minutes", { count: m });
  const h = Math.floor(m / 60);
  const rest = m % 60;
  return rest === 0
    ? t("daemon.connectionWatchdog.duration.hours", { count: h })
    : t("daemon.connectionWatchdog.duration.hoursMinutes", { hours: h, minutes: rest });
}

/** Text of the macOS notification (no message data; state only). */
export function watchdogNotice(action: WatchdogAction): { title: string; body: string } {
  switch (action.kind) {
    case "notify_down": {
      const reason = action.reason ?? t("daemon.connectionWatchdog.noReason");
      const why =
        action.state === "logged_out"
          ? t("daemon.connectionWatchdog.why.loggedOut")
          : action.state === "awaiting_login"
            ? t("daemon.connectionWatchdog.why.awaitingLogin")
            : action.state === "stopped"
              ? t("daemon.connectionWatchdog.why.stopped", { reason })
              : t("daemon.connectionWatchdog.why.reconnecting", { reason });
      return {
        title: t("daemon.connectionWatchdog.down.title"),
        body: t("daemon.connectionWatchdog.down.body", { downFor: minutes(action.downForMs), why }),
      };
    }
    case "notify_up":
      return {
        title: t("daemon.connectionWatchdog.up.title"),
        body: t("daemon.connectionWatchdog.up.body", { downFor: minutes(action.downForMs) }),
      };
    case "restart":
      return {
        title: t("daemon.connectionWatchdog.restart.title"),
        body: t("daemon.connectionWatchdog.restart.body", { downFor: minutes(action.downForMs) }),
      };
  }
}
