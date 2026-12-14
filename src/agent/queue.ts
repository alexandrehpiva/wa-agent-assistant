/**
 * FIFO queue of the assistant: one run at a time across every channel, a coalescing window to merge consecutive
 * messages, a cap on pending items and cancellation. Generic in the item; the pipeline decides what a turn is.
 * Timers come from the injectable `Clock` (tests never sleep).
 */
import type { Clock } from "../core/agent-ports.js";

export interface RunQueueOptions<T> {
  clock: Clock;
  /** Wait, counted from the first idle item, to merge consecutive messages; 0 = start right away. */
  coalesceWindowMs: number;
  /**
   * Pending items beyond this cap are refused (the owner gets "busy"). A function is read on every enqueue, so a
   * change made from the Settings area or `wa agent set` applies at once.
   */
  maxQueue: number | (() => number);
  /**
   * Which group an item belongs to (the conversation, for the pipeline). A turn merges the waiting items of one group,
   * skipping those of other groups that arrived in between (so a message of another conversation does not split one
   * conversation's burst into two turns), and a batch never mixes conversations. Turns run in the order their group
   * first appears in the queue; inside a turn the items keep their arrival order. Absent: every item is of the same
   * group.
   */
  groupOf?(item: T): string;
  /** Runs ONE turn with all the merged items. The signal is aborted by `cancelAll`/`dispose`. */
  execute(batch: T[], signal: AbortSignal): Promise<void>;
  /** Unexpected error from `execute` (it never takes the queue down). */
  onError?(error: unknown, batch: T[]): void;
}

export type EnqueueResult = "queued" | "full";

export class RunQueue<T> {
  private pending: T[] = [];
  private current: AbortController | null = null;
  /** The group of the turn that is running (`null` when none). */
  private currentGroup: string | null = null;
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

  /** The items waiting, oldest first (a copy: changing it changes nothing). */
  waiting(): readonly T[] {
    return [...this.pending];
  }

  enqueue(item: T): EnqueueResult {
    if (this.disposed) return "full";
    const cap = typeof this.options.maxQueue === "function" ? this.options.maxQueue() : this.options.maxQueue;
    if (this.pending.length >= cap) return "full";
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

  /**
   * Turns ahead of a pending item, counting the one running: 0 starts as soon as the window closes, 1 means one turn
   * is ahead. `null` when the item is not waiting. The waiting items of one group are one turn.
   */
  positionOf(item: T): number | null {
    if (!this.pending.includes(item)) return null;
    return (this.current === null ? 0 : 1) + this.turnsBefore(this.groupKey(item));
  }

  /** Turns ahead of an item of `group` that would be enqueued now (it joins the waiting turn of its group, if any). */
  positionIfEnqueued(group: string): number {
    return (this.current === null ? 0 : 1) + this.turnsBefore(group);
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

  /**
   * Cancels only what belongs to `group`: the pending items of that group are dropped, and the running turn is aborted
   * only when it is of that group. The other groups keep their turns and their place in the queue. The coalescing
   * window stays open while items of other groups are waiting.
   */
  cancelGroup(group: string): { cancelledRun: boolean; dropped: T[] } {
    const dropped = this.pending.filter((item) => this.groupKey(item) === group);
    this.pending = this.pending.filter((item) => this.groupKey(item) !== group);
    if (this.pending.length === 0) {
      this.cancelTimer?.();
      this.cancelTimer = null;
    }
    const cancelledRun = this.current !== null && this.currentGroup === group;
    if (cancelledRun) this.current?.abort();
    this.settle();
    return { cancelledRun, dropped };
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

  private groupKey(item: T): string {
    return this.options.groupOf?.(item) ?? "";
  }

  /**
   * How many waiting turns run before the one of `group`: the groups that appear in the queue ahead of its first item
   * (all of them when the group is not waiting, as it would go behind).
   */
  private turnsBefore(group: string): number {
    const seen = new Set<string>();
    for (const item of this.pending) {
      const key = this.groupKey(item);
      if (key === group) break;
      seen.add(key);
    }
    return seen.size;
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

  /** Every waiting item of the group of the first one, in arrival order; the rest stay pending, in order. */
  private takeBatch(): T[] {
    const first = this.pending[0];
    if (first === undefined || this.options.groupOf === undefined) {
      const all = this.pending;
      this.pending = [];
      return all;
    }
    const group = this.groupKey(first);
    const batch = this.pending.filter((item) => this.groupKey(item) === group);
    this.pending = this.pending.filter((item) => this.groupKey(item) !== group);
    return batch;
  }

  /** Runs turns in sequence while items are pending: when one ends, the accumulated items become the next. */
  private async drain(): Promise<void> {
    while (this.pending.length > 0 && this.current === null && !this.disposed) {
      const batch = this.takeBatch();
      const controller = new AbortController();
      this.current = controller;
      this.currentGroup = this.groupKey(batch[0] as T);
      try {
        await this.options.execute(batch, controller.signal);
      } catch (error) {
        this.options.onError?.(error, batch);
      } finally {
        this.current = null;
        this.currentGroup = null;
      }
    }
    this.settle();
  }
}
