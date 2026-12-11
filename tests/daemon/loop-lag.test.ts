import { describe, expect, it } from "vitest";
import { startLoopLagMonitor } from "../../src/daemon/loop-lag.js";

/** Manual timer: the test decides when the "timer" fires and what time it is. */
function harness() {
  let clock = 0;
  let tick: () => void = () => undefined;
  let cleared = false;
  const stalls: number[] = [];
  const monitor = startLoopLagMonitor({
    intervalMs: 500,
    warnMs: 1000,
    now: () => clock,
    setTimer: (fn) => {
      tick = fn;
      return { unref: () => undefined };
    },
    clearTimer: () => {
      cleared = true;
    },
    onStall: (lag) => stalls.push(lag),
  });
  return {
    stalls,
    monitor,
    cleared: () => cleared,
    fireAt: (at: number) => {
      clock = at;
      tick();
    },
  };
}

describe("event loop stall detector", () => {
  it("Given timer ticks on time, When they fire, Then nothing is reported", () => {
    const h = harness();
    h.fireAt(500);
    h.fireAt(1000);
    h.fireAt(1500);
    expect(h.stalls).toEqual([]);
  });

  it("Given a tick late by less than the warn threshold, When it fires, Then nothing is reported", () => {
    const h = harness();
    h.fireAt(500 + 999);
    expect(h.stalls).toEqual([]);
  });

  it("Given the loop was blocked for 4 s, When the tick finally fires, Then the lateness is reported once and the next tick is measured from it", () => {
    const h = harness();
    h.fireAt(500);
    h.fireAt(500 + 500 + 4000);
    expect(h.stalls).toEqual([4000]);
    h.fireAt(5500 + 500);
    expect(h.stalls).toEqual([4000]);
  });

  it("Given the monitor is stopped, When stop is called, Then the timer is cleared", () => {
    const h = harness();
    h.monitor.stop();
    expect(h.cleared()).toBe(true);
  });
});
