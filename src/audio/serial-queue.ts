/** Serial queue: one task at a time, in arrival order. A task aborted while waiting never starts. */
export class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve();
  private pending = 0;

  get size(): number {
    return this.pending;
  }

  run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    this.pending += 1;
    const result = this.tail.then(async () => {
      signal?.throwIfAborted();
      return task();
    });
    const settle = () => {
      this.pending -= 1;
    };
    // The tail never rejects, so a failure does not block whoever comes next.
    this.tail = result.then(settle, settle);
    return result;
  }
}
