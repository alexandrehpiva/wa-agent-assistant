/**
 * Wait waker: whoever waits for a condition is registered and re-evaluated on every `notify()`.
 * Used by the message long-poll and by the QR wait during login.
 */
export class Notifier {
  private readonly listeners = new Set<() => void>();
  private readonly cancellers = new Set<() => void>();

  notify(): void {
    for (const listener of [...this.listeners]) listener();
  }

  /** Cancels every wait in progress (they resolve `false`). Used on logout. */
  cancelAll(): void {
    for (const cancel of [...this.cancellers]) cancel();
  }

  /** Resolves `true` once `check()` becomes true; `false` on timeout or abort. */
  waitUntil(check: () => boolean, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    if (check()) return Promise.resolve(true);
    if (signal?.aborted || timeoutMs <= 0) return Promise.resolve(false);
    return new Promise((resolve) => {
      const finish = (value: boolean): void => {
        clearTimeout(timer);
        this.listeners.delete(onNotify);
        this.cancellers.delete(onAbort);
        signal?.removeEventListener("abort", onAbort);
        resolve(value);
      };
      const onNotify = (): void => {
        if (check()) finish(true);
      };
      const onAbort = (): void => finish(false);
      const timer = setTimeout(() => finish(false), timeoutMs);
      this.listeners.add(onNotify);
      this.cancellers.add(onAbort);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}
