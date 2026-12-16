import { describe, expect, it, vi } from "vitest";
import { type Change, createChangeBus } from "../../src/contracts/bus.js";

const SUBJECT_CHANGE: Change = { type: "subject", subjectId: "subject-1" };

describe("change bus", () => {
  it("Given a subscriber, When a change is published, Then the subscriber receives it", () => {
    const bus = createChangeBus();
    const listener = vi.fn();
    bus.subscribe(listener);

    bus.publish(SUBJECT_CHANGE);

    expect(listener).toHaveBeenCalledExactlyOnceWith(SUBJECT_CHANGE);
  });

  it("Given two subscribers, When a change is published, Then both receive it", () => {
    const bus = createChangeBus();
    const first = vi.fn();
    const second = vi.fn();
    bus.subscribe(first);
    bus.subscribe(second);

    bus.publish({ type: "ingest" });

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("Given a subscriber that unsubscribed, When a change is published, Then it is not called", () => {
    const bus = createChangeBus();
    const listener = vi.fn();
    const unsubscribe = bus.subscribe(listener);

    unsubscribe();
    bus.publish(SUBJECT_CHANGE);

    expect(listener).not.toHaveBeenCalled();
  });

  it("Given a subscriber that unsubscribed, When another one stays, Then the other still receives changes", () => {
    const bus = createChangeBus();
    const gone = vi.fn();
    const stays = vi.fn();
    const unsubscribe = bus.subscribe(gone);
    bus.subscribe(stays);

    unsubscribe();
    bus.publish(SUBJECT_CHANGE);

    expect(stays).toHaveBeenCalledTimes(1);
  });

  it("Given a listener that throws, When a change is published, Then the other listeners still run", () => {
    const bus = createChangeBus();
    const after = vi.fn();
    bus.subscribe(() => {
      throw new Error("closed stream");
    });
    bus.subscribe(after);

    expect(() => bus.publish({ type: "event", eventId: "event-1", subjectId: null })).not.toThrow();
    expect(after).toHaveBeenCalledTimes(1);
  });

  it("Given no subscribers, When a change is published, Then nothing happens", () => {
    const bus = createChangeBus();

    expect(() => bus.publish({ type: "view", viewId: "view-1", subjectId: "subject-1" })).not.toThrow();
  });
});
