/** Timers driven by hand: `advance(ms)` runs what is due, in order, so a test waits for a period without waiting. */
import type { TimerHandle, Timers } from "../../src/contracts/chat.js";

interface Task {
  at: number;
  callback: () => void;
  every: number | null;
}

export class ManualTimers implements Timers {
  private clock = 0;
  private nextId = 1;
  private readonly tasks = new Map<number, Task>();

  get now(): number {
    return this.clock;
  }

  /** Timers waiting to fire. */
  get pending(): number {
    return this.tasks.size;
  }

  setTimeout(callback: () => void, ms: number): TimerHandle {
    return this.add({ at: this.clock + ms, callback, every: null });
  }

  clearTimeout(handle: TimerHandle): void {
    this.tasks.delete(handle as number);
  }

  setInterval(callback: () => void, ms: number): TimerHandle {
    return this.add({ at: this.clock + ms, callback, every: ms });
  }

  clearInterval(handle: TimerHandle): void {
    this.tasks.delete(handle as number);
  }

  /** Moves the clock forward, firing every timer that falls due on the way, earliest first. */
  advance(ms: number): void {
    const target = this.clock + ms;
    for (;;) {
      const due = [...this.tasks.entries()]
        .filter(([, task]) => task.at <= target)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (due === undefined) break;
      const [id, task] = due;
      this.clock = task.at;
      if (task.every === null) this.tasks.delete(id);
      else task.at += task.every;
      task.callback();
    }
    this.clock = target;
  }

  private add(task: Task): number {
    const id = this.nextId++;
    this.tasks.set(id, task);
    return id;
  }
}
