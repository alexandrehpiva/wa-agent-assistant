import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PRESENCE_RENEW_MS,
  PresenceController,
  type PresenceState,
} from "../../../src/agent/reply/presence.js";

let sent: PresenceState[];
beforeEach(() => {
  vi.useFakeTimers();
  sent = [];
});
afterEach(() => vi.useRealTimers());

const controller = (enabled = true, send: (s: PresenceState) => unknown = (s) => sent.push(s)) =>
  new PresenceController({ send, enabled: () => enabled });

describe("typing indicator in the owner's chat", () => {
  it("Given one run, when it starts and ends, then composing goes out once and paused once", () => {
    const presence = controller();
    const end = presence.begin();
    expect(sent).toEqual(["composing"]);
    end();
    expect(sent).toEqual(["composing", "paused"]);
  });

  it("Given a long run, when time passes, then composing is renewed before the presence expires and stops after the end", () => {
    const presence = controller();
    const end = presence.begin();
    vi.advanceTimersByTime(PRESENCE_RENEW_MS * 3);
    expect(sent).toEqual(["composing", "composing", "composing", "composing"]);
    end();
    vi.advanceTimersByTime(PRESENCE_RENEW_MS * 3);
    expect(sent.at(-1)).toBe("paused");
    expect(sent.filter((s) => s === "composing")).toHaveLength(4);
  });

  it("Given two overlapping runs, when the first ends, then the indicator stays until the last one ends", () => {
    const presence = controller();
    const endA = presence.begin();
    const endB = presence.begin();
    endA();
    expect(sent).not.toContain("paused");
    expect(presence.activeCount).toBe(1);
    endB();
    expect(sent).toEqual(["composing", "paused"]);
  });

  it("Given the end called twice, when counted, then the second call does nothing", () => {
    const presence = controller();
    const endA = presence.begin();
    const endB = presence.begin();
    endA();
    endA();
    expect(presence.activeCount).toBe(1);
    endB();
    expect(sent).toEqual(["composing", "paused"]);
  });

  it("Given the indicator is off in the configuration, when a run starts and ends, then nothing is sent", () => {
    const presence = controller(false);
    presence.begin()();
    vi.advanceTimersByTime(PRESENCE_RENEW_MS * 2);
    expect(sent).toEqual([]);
  });

  it("Given the send fails or throws, when used, then the run is never affected", () => {
    const failing = controller(true, () => {
      throw new Error("offline");
    });
    expect(() => failing.begin()()).not.toThrow();
    const rejecting = controller(true, () => Promise.reject(new Error("offline")));
    expect(() => rejecting.begin()()).not.toThrow();
  });

  it("Given the pipeline stops with runs still active, when disposed, then renewal stops and paused goes out", () => {
    const presence = controller();
    presence.begin();
    presence.begin();
    presence.dispose();
    vi.advanceTimersByTime(PRESENCE_RENEW_MS * 2);
    expect(sent).toEqual(["composing", "paused"]);
  });
});
