/**
 * FIFO queue of the assistant conversation: one run at a time, a coalescing window to merge consecutive
 * messages, a cap on pending items and cancellation. Generic in the item; the pipeline decides what a turn is.
 * Timers come from the injectable `Clock` (tests never sleep).
 */
import type { Clock } from "../core/agent-ports.js";

export interface RunQueueOptions<T> {
  clock: Clock;
  /** Wait, counted from the first idle item, to merge consecutive messages; 0 = start right away. */
  coalesceWindowMs: number;
  /** Pending items beyond this cap are refused (the owner gets "busy"). */
  maxQueue: number;
  /** Runs ONE turn with all the merged items. The signal is aborted by `cancelAll`/`dispose`. */
  execute(batch: T[], signal: AbortSignal): Promise<void>;
  /** Unexpected error from `execute` (it never takes the queue down). */
  onError?(error: unknown, batch: T[]): void;
}

export type EnqueueResult = "queued" | "full";

export class RunQueue<T> {
  private pending: T[] = [];
  private current: AbortController | null = null;
  private cancelTimer: (() => void) | null = null;
  private waiters: (() => void)[] = [];
  private disposed = false;

  constructor(private readonly options: RunQueueOptions<T>) {}

  /** Items waiting (the running turn is not counted). */
  get depth(): number {
    return this.pending.length;
  }

  get running(): boolean {
    return this.current !== null;
  }

  enqueue(item: T): EnqueueResult {
    if (this.disposed) return "full";
    if (this.pending.length >= this.options.maxQueue) return "full";
    this.pending.push(item);
    if (this.current === null && this.cancelTimer === null) this.schedule();
    return "queued";
  }

  /**
   * Enqueues a group of items that must go together in a single turn (recovery of delayed messages). The pending
   * cap does not apply: the caller has already limited the size of the group.
   */
  enqueueMany(items: readonly T[]): EnqueueResult {
    if (this.disposed) return "full";
    this.pending.push(...items);
    if (this.current === null && this.cancelTimer === null) this.schedule();
    return "queued";
  }

  /** Aborts the running turn (if any). Pending items stay. */
  cancelCurrent(): boolean {
    if (this.current === null) return false;
    this.current.abort();
    return true;
  }

  /** Drops pending items and the coalescing window; returns what was dropped. */
  clearPending(): T[] {
    this.cancelTimer?.();
    this.cancelTimer = null;
    const dropped = this.pending;
    this.pending = [];
    this.settle();
    return dropped;
  }

  /** `/cancel`: aborts the current turn and drops the pending items. */
  cancelAll(): { cancelledRun: boolean; dropped: T[] } {
    const dropped = this.clearPending();
    return { cancelledRun: this.cancelCurrent(), dropped };
  }

  /** Resolves when there is no turn, window or pending item. */
  whenIdle(): Promise<void> {
    if (this.isIdle()) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  dispose(): void {
    this.disposed = true;
    this.clearPending();
    this.cancelCurrent();
  }

  private isIdle(): boolean {
    return this.current === null && this.cancelTimer === null && this.pending.length === 0;
  }

  private settle(): void {
    if (!this.isIdle()) return;
    const waiters = this.waiters;
    this.waiters = [];
    for (const resolve of waiters) resolve();
  }

  private schedule(): void {
    if (this.options.coalesceWindowMs <= 0) {
      this.cancelTimer = this.options.clock.setTimer(() => this.fire(), 0);
      return;
    }
    this.cancelTimer = this.options.clock.setTimer(() => this.fire(), this.options.coalesceWindowMs);
  }

  private fire(): void {
    this.cancelTimer = null;
    void this.drain();
  }

  /** Runs turns in sequence while items are pending: when one ends, the accumulated items become the next. */
  private async drain(): Promise<void> {
    while (this.pending.length > 0 && this.current === null && !this.disposed) {
      const batch = this.pending;
      this.pending = [];
      const controller = new AbortController();
      this.current = controller;
      try {
        await this.options.execute(batch, controller.signal);
      } catch (error) {
        this.options.onError?.(error, batch);
      } finally {
        this.current = null;
      }
    }
    this.settle();
  }
}
