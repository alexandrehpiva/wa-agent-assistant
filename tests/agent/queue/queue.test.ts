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

  it("given the limit given as a function, when it changes, then the next enqueue uses the new value", () => {
    let limit = 1;
    const queue = new RunQueue<string>({
      clock: new FakeClock(),
      coalesceWindowMs: 1500,
      maxQueue: () => limit,
      execute: () => new Promise<void>(() => undefined),
    });

    expect(queue.enqueue("a")).toBe("queued");
    expect(queue.enqueue("b")).toBe("full");
    limit = 3;

    expect(queue.enqueue("b")).toBe("queued");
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

describe("RunQueue with groups (one turn at a time across conversations)", () => {
  function grouped() {
    const clock = new FakeClock();
    const batches: string[][] = [];
    const gates: { release: () => void }[] = [];
    const queue = new RunQueue<string>({
      clock,
      coalesceWindowMs: 0,
      maxQueue: 10,
      groupOf: (item) => item.split(":")[0] ?? "",
      execute: (batch) => {
        batches.push(batch);
        return new Promise<void>((resolve) => gates.push({ release: resolve }));
      },
    });
    return { clock, queue, batches, gates };
  }

  it("given items of two groups pending together, when the turn starts, then a batch never mixes them and each waits its turn in arrival order", async () => {
    const { clock, queue, batches, gates } = grouped();
    queue.enqueue("wa:1");
    clock.advance(1);
    await flush();
    queue.enqueue("web:1");
    queue.enqueue("wa:2");
    queue.enqueue("wa:3");

    gates[0]?.release();
    await flush();
    gates[1]?.release();
    await flush();
    gates[2]?.release();
    await flush();

    expect(batches).toEqual([["wa:1"], ["web:1"], ["wa:2", "wa:3"]]);
  });

  it("given a burst of one group split by an item of another, when the turn starts, then the burst is still one turn and the other item has its own", async () => {
    const { clock, queue, batches, gates } = grouped();
    queue.enqueue("wa:1");
    clock.advance(1);
    await flush();
    queue.enqueue("wa:2");
    queue.enqueue("web:1");
    queue.enqueue("wa:3");

    expect(queue.positionOf("wa:2")).toBe(1);
    expect(queue.positionOf("wa:3")).toBe(1);
    expect(queue.positionOf("web:1")).toBe(2);
    expect(queue.positionIfEnqueued("wa")).toBe(1);
    expect(queue.positionIfEnqueued("web")).toBe(2);
    gates[0]?.release();
    await flush();
    gates[1]?.release();
    await flush();
    gates[2]?.release();
    await flush();

    expect(batches).toEqual([["wa:1"], ["wa:2", "wa:3"], ["web:1"]]);
  });

  it("given a turn running, when an item of another group is enqueued, then positionOf counts the running turn and the turns ahead", async () => {
    const { clock, queue } = grouped();
    queue.enqueue("wa:1");
    clock.advance(1);
    await flush();

    queue.enqueue("web:1");
    queue.enqueue("wa:2");
    queue.enqueue("wa:3");

    expect(queue.positionOf("web:1")).toBe(1);
    expect(queue.positionOf("wa:2")).toBe(2);
    // Same group as the one before: the same turn.
    expect(queue.positionOf("wa:3")).toBe(2);
    expect(queue.positionOf("never-enqueued")).toBeNull();
  });

  it("given nothing running and one item waiting, when its position is read, then it is 0", () => {
    const { queue } = grouped();
    queue.enqueue("web:1");

    expect(queue.positionOf("web:1")).toBe(0);
  });

  it("given pending turns, when the position of a new item is asked before enqueueing, then it joins the last turn of its group or goes behind", async () => {
    const { clock, queue } = grouped();
    queue.enqueue("wa:1");
    clock.advance(1);
    await flush();
    queue.enqueue("web:1");

    expect(queue.positionIfEnqueued("web")).toBe(1);
    expect(queue.positionIfEnqueued("wa")).toBe(2);
  });
  it("given a running turn of one group and pending items of two, when that group is cancelled, then only its own items go and the other turn keeps running", async () => {
    const { clock, queue, batches, gates } = grouped();
    queue.enqueue("wa:1");
    clock.advance(1);
    await flush();
    queue.enqueue("web:1");
    queue.enqueue("wa:2");

    const result = queue.cancelGroup("web");

    expect(result).toEqual({ cancelledRun: false, dropped: ["web:1"] });
    expect(queue.running).toBe(true);
    expect(queue.depth).toBe(1);
    gates[0]?.release();
    await flush();
    expect(batches).toEqual([["wa:1"], ["wa:2"]]);
  });

  it("given a running turn of the group, when that group is cancelled, then the turn is aborted and the others wait on", async () => {
    const clock = new FakeClock();
    const signals: AbortSignal[] = [];
    const batches: string[][] = [];
    const queue = new RunQueue<string>({
      clock,
      coalesceWindowMs: 0,
      maxQueue: 10,
      groupOf: (item) => item.split(":")[0] ?? "",
      execute: (batch, signal) => {
        batches.push(batch);
        signals.push(signal);
        return new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
      },
    });
    queue.enqueue("web:1");
    clock.advance(1);
    await flush();
    queue.enqueue("wa:1");

    const result = queue.cancelGroup("web");
    await flush();

    expect(result).toEqual({ cancelledRun: true, dropped: [] });
    expect(signals[0]?.aborted).toBe(true);
    // The turn of the other group starts once the cancelled one has ended.
    expect(batches).toEqual([["web:1"], ["wa:1"]]);
  });

  it("given nothing of the group anywhere, when it is cancelled, then nothing changes", async () => {
    const { clock, queue, gates } = grouped();
    queue.enqueue("wa:1");
    clock.advance(1);
    await flush();

    expect(queue.cancelGroup("web")).toEqual({ cancelledRun: false, dropped: [] });
    expect(queue.running).toBe(true);
    expect(gates).toHaveLength(1);
  });
});
