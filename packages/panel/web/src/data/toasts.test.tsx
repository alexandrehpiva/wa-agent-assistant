import { afterEach, describe, expect, it, vi } from "vitest";
import { createToastStore } from "./toasts.js";

afterEach(() => vi.useRealTimers());

describe("toast store", () => {
  it("Given a notice with a duration, When the time passes, Then it goes away on its own", () => {
    vi.useFakeTimers();
    const store = createToastStore();

    store.push({ text: "um", seconds: 10 });
    vi.advanceTimersByTime(9_999);
    expect(store.getSnapshot()).toHaveLength(1);
    vi.advanceTimersByTime(2);

    expect(store.getSnapshot()).toHaveLength(0);
  });

  it("Given a held notice, When it is released, Then the countdown restarts from the full time", () => {
    vi.useFakeTimers();
    const store = createToastStore();
    const id = store.push({ text: "um", seconds: 10 });

    vi.advanceTimersByTime(8_000);
    store.hold(id);
    vi.advanceTimersByTime(60_000);
    expect(store.getSnapshot()).toHaveLength(1);
    store.release(id);
    vi.advanceTimersByTime(9_000);
    expect(store.getSnapshot()).toHaveLength(1);
    vi.advanceTimersByTime(1_100);

    expect(store.getSnapshot()).toHaveLength(0);
  });

  it("Given more notices than fit, When another arrives, Then the oldest is dropped", () => {
    const store = createToastStore();
    for (const text of ["a", "b", "c", "d"]) store.push({ text, seconds: 60 });

    expect(store.getSnapshot().map((toast) => toast.text)).toEqual(["b", "c", "d"]);
    store.dismiss(store.getSnapshot()[0]?.id ?? 0);
    expect(store.getSnapshot()).toHaveLength(2);
  });
});
