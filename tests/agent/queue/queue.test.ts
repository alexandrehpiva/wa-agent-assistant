import { describe, expect, it } from "vitest";
import { RunQueue } from "../../../src/agent/queue.js";
import { FakeClock } from "../../helpers/fake-clock.js";
import { flush } from "../pipeline/helpers.js";

function fixture(over: { coalesceWindowMs?: number; maxQueue?: number } = {}) {
  const clock = new FakeClock();
  const batches: string[][] = [];
  const gates: { release: () => void; signal: AbortSignal }[] = [];
  const errors: unknown[] = [];
  const queue = new RunQueue<string>({
    clock,
    coalesceWindowMs: over.coalesceWindowMs ?? 1500,
    maxQueue: over.maxQueue ?? 5,
    execute: (batch, signal) => {
      batches.push(batch);
      return new Promise<void>((resolve) => {
        const finish = () => resolve();
        gates.push({ release: finish, signal });
        signal.addEventListener("abort", finish);
      });
    },
    onError: (e) => errors.push(e),
  });
  return { clock, queue, batches, gates, errors };
}

describe("RunQueue", () => {
  it("given items inside the coalescing window, when it elapses, then they run as one batch", async () => {
    const { clock, queue, batches } = fixture();

    queue.enqueue("a");
    clock.advance(1000);
    queue.enqueue("b");
    expect(batches).toHaveLength(0);
    clock.advance(500);
    await flush();

    expect(batches).toEqual([["a", "b"]]);
  });

  it("given a run in progress, when more items arrive, then they wait and merge into the next batch immediately after", async () => {
    const { clock, queue, batches, gates } = fixture();
    queue.enqueue("a");
    clock.advance(1500);
    await flush();

    queue.enqueue("b");
    queue.enqueue("c");
    expect(queue.depth).toBe(2);
    expect(queue.running).toBe(true);
    gates[0]?.release();
    await flush();

    expect(batches).toEqual([["a"], ["b", "c"]]);
  });

  it("given the pending limit, when exceeded, then the item is refused", () => {
    const { queue } = fixture({ maxQueue: 2 });

    expect(queue.enqueue("a")).toBe("queued");
    expect(queue.enqueue("b")).toBe("queued");
    expect(queue.enqueue("c")).toBe("full");
    expect(queue.depth).toBe(2);
  });

  it("given a run and pending items, when cancelAll, then the run is aborted and the pending are returned", async () => {
    const { clock, queue, gates } = fixture();
    queue.enqueue("a");
    clock.advance(1500);
    await flush();
    queue.enqueue("b");

    const result = queue.cancelAll();
    await flush();

    expect(result).toEqual({ cancelledRun: true, dropped: ["b"] });
    expect(gates[0]?.signal.aborted).toBe(true);
    expect(queue.running).toBe(false);
    await queue.whenIdle();
  });

  it("given only a pending coalescing window, when cancelAll, then nothing ever runs", async () => {
    const { clock, queue, batches } = fixture();
    queue.enqueue("a");

    expect(queue.cancelAll()).toEqual({ cancelledRun: false, dropped: ["a"] });
    clock.advance(5000);
    await flush();

    expect(batches).toEqual([]);
    expect(clock.pendingTimers).toBe(0);
  });

  it("given zero coalescing window, when an item arrives, then it starts on the next timer tick", async () => {
    const { clock, queue, batches } = fixture({ coalesceWindowMs: 0 });

    queue.enqueue("a");
    clock.advance(0);
    await flush();

    expect(batches).toEqual([["a"]]);
  });

  it("given execute throws, when it fails, then the error is reported and the queue keeps working", async () => {
    const clock = new FakeClock();
    const errors: unknown[] = [];
    let calls = 0;
    const queue = new RunQueue<string>({
      clock,
      coalesceWindowMs: 0,
      maxQueue: 5,
      execute: async () => {
        calls += 1;
        if (calls === 1) throw new Error("boom");
      },
      onError: (e) => errors.push(e),
    });

    queue.enqueue("a");
    clock.advance(0);
    await flush();
    queue.enqueue("b");
    clock.advance(0);
    await flush();

    expect(errors).toHaveLength(1);
    expect(calls).toBe(2);
  });

  it("given a disposed queue, when an item arrives, then it is refused", () => {
    const { queue } = fixture();

    queue.dispose();

    expect(queue.enqueue("a")).toBe("full");
  });

  it("given work in flight, when whenIdle is awaited, then it resolves only after the run ends", async () => {
    const { clock, queue, gates } = fixture();
    queue.enqueue("a");
    clock.advance(1500);
    await flush();
    let idle = false;
    void queue.whenIdle().then(() => {
      idle = true;
    });

    await flush();
    expect(idle).toBe(false);
    gates[0]?.release();
    await flush();

    expect(idle).toBe(true);
  });
});
