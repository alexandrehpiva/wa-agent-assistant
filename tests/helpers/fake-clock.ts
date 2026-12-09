/**
 * Fake clock for the assistant tests: time and timers under the test's control, without sleeping.
 */
import type { Clock } from "../../src/core/agent-ports.js";

interface Timer {
  id: number;
  at: number;
  fn: () => void;
}

export class FakeClock implements Clock {
  private current: number;
  private nextId = 1;
  private timers: Timer[] = [];

  constructor(startMs = 1_800_000_000_000) {
    this.current = startMs;
  }

  now(): number {
    return this.current;
  }

  setTimer(fn: () => void, delayMs: number): () => void {
    const timer: Timer = { id: this.nextId++, at: this.current + Math.max(0, delayMs), fn };
    this.timers.push(timer);
    return () => {
      this.timers = this.timers.filter((t) => t.id !== timer.id);
    };
  }

  /** Timers neither fired nor cancelled yet. */
  get pendingTimers(): number {
    return this.timers.length;
  }

  /** Sets the current instant without firing anything (going back in time is allowed too). */
  set(ms: number): void {
    this.current = ms;
  }

  /** Advances time and fires the due timers in order (including those created during the advance). */
  advance(ms: number): void {
    const target = this.current + ms;
    for (;;) {
      const due = this.timers.filter((t) => t.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      this.timers = this.timers.filter((t) => t.id !== due.id);
      this.current = Math.max(this.current, due.at);
      due.fn();
    }
    this.current = target;
  }
}
