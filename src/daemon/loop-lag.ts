/**
 * Event-loop stall detector. The daemon answers every client (`/health` included) from one thread, so a stretch of
 * synchronous work (a database sweep, a scan of many files, a starved CPU) leaves every client without an answer for
 * as long as it lasts. A timer that should fire every `intervalMs` and fires later than `warnMs` over that is
 * the direct evidence of such a stretch, so the daemon logs it. It only observes: nothing about the loop changes.
 */

export interface LoopLagOptions {
  /** How often the probe timer should fire. */
  intervalMs?: number;
  /** Lateness, over the interval, from which a stall is reported. */
  warnMs?: number;
  /** Called with the lateness in ms of each reported stall. */
  onStall(lagMs: number): void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => { unref?(): unknown };
  clearTimer?: (handle: unknown) => void;
}

export interface LoopLagMonitor {
  stop(): void;
}

export const LOOP_LAG_INTERVAL_MS = 500;
export const LOOP_LAG_WARN_MS = 1_000;

export function startLoopLagMonitor(options: LoopLagOptions): LoopLagMonitor {
  const intervalMs = options.intervalMs ?? LOOP_LAG_INTERVAL_MS;
  const warnMs = options.warnMs ?? LOOP_LAG_WARN_MS;
  const now = options.now ?? Date.now;
  const setTimer = options.setTimer ?? ((fn, ms) => setInterval(fn, ms));
  const clearTimer = options.clearTimer ?? ((h) => clearInterval(h as NodeJS.Timeout));
  let expectedAt = now() + intervalMs;
  const handle = setTimer(() => {
    const at = now();
    const lag = at - expectedAt;
    expectedAt = at + intervalMs;
    if (lag >= warnMs) options.onStall(Math.round(lag));
  }, intervalMs);
  handle.unref?.();
  return { stop: () => clearTimer(handle) };
}
