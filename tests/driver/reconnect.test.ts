import { DisconnectReason } from "baileys";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BACKOFF_CAP_MS,
  classifyDisconnect,
  computeBackoffMs,
  MAX_BAD_SESSION_RETRIES,
  ReconnectScheduler,
} from "../../src/driver/reconnect.js";

const base = { registered: true, awaitingLogin: false, badSessionRetries: 0 };

describe("computeBackoffMs", () => {
  it("Given increasing attempts and no jitter randomness When computed Then it doubles and is capped at 60s", () => {
    const min = (attempt: number) => computeBackoffMs(attempt, { random: () => 0 });
    expect(min(0)).toBe(500);
    expect(min(1)).toBe(1_000);
    expect(min(2)).toBe(2_000);
    expect(min(10)).toBe(BACKOFF_CAP_MS / 2);
    expect(min(100)).toBe(BACKOFF_CAP_MS / 2);
  });

  it("Given maximum jitter When computed Then the delay reaches but never exceeds the cap", () => {
    const max = (attempt: number) => computeBackoffMs(attempt, { random: () => 0.999999 });
    expect(max(0)).toBeLessThanOrEqual(1_000);
    expect(max(50)).toBeLessThanOrEqual(BACKOFF_CAP_MS);
    expect(max(50)).toBeGreaterThan(BACKOFF_CAP_MS - 5);
  });

  it("Given any attempt When computed with real randomness Then it stays inside [exp/2, exp]", () => {
    for (let attempt = 0; attempt < 12; attempt++) {
      const exp = Math.min(BACKOFF_CAP_MS, 1_000 * 2 ** attempt);
      const value = computeBackoffMs(attempt);
      expect(value).toBeGreaterThanOrEqual(Math.floor(exp / 2));
      expect(value).toBeLessThanOrEqual(exp);
    }
  });
});

describe("classifyDisconnect", () => {
  it("Given 401 When classified Then logged_out (never reconnect)", () => {
    expect(classifyDisconnect(DisconnectReason.loggedOut, base)).toEqual({ action: "logged_out" });
  });

  it("Given 515 When classified Then restart", () => {
    expect(classifyDisconnect(DisconnectReason.restartRequired, base).action).toBe("restart");
  });

  it("Given 440 connectionReplaced When classified Then stop without reconnecting", () => {
    expect(classifyDisconnect(DisconnectReason.connectionReplaced, base)).toEqual({
      action: "stop",
      reason: "connection_replaced",
    });
  });

  it("Given 411 and 403 When classified Then stop", () => {
    expect(classifyDisconnect(DisconnectReason.multideviceMismatch, base).action).toBe("stop");
    expect(classifyDisconnect(DisconnectReason.forbidden, base).action).toBe("stop");
  });

  it("Given badSession When retries are exhausted Then stop, otherwise backoff", () => {
    expect(classifyDisconnect(DisconnectReason.badSession, base).action).toBe("backoff");
    expect(
      classifyDisconnect(DisconnectReason.badSession, { ...base, badSessionRetries: MAX_BAD_SESSION_RETRIES })
        .action,
    ).toBe("stop");
  });

  it("Given 408 while awaiting login on an unpaired account When classified Then stop (qr expired)", () => {
    expect(
      classifyDisconnect(DisconnectReason.timedOut, {
        registered: false,
        awaitingLogin: true,
        badSessionRetries: 0,
      }),
    ).toEqual({ action: "stop", reason: "qr_expired" });
    expect(classifyDisconnect(DisconnectReason.timedOut, base).action).toBe("backoff");
  });

  it("Given transient codes or no code When classified Then backoff", () => {
    expect(classifyDisconnect(DisconnectReason.connectionClosed, base).action).toBe("backoff");
    expect(classifyDisconnect(DisconnectReason.unavailableService, base).action).toBe("backoff");
    expect(classifyDisconnect(undefined, base).action).toBe("backoff");
  });
});

describe("ReconnectScheduler", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("Given a pending timer When scheduling again Then the second request is ignored (single timer)", () => {
    const scheduler = new ReconnectScheduler();
    const task = vi.fn();
    expect(scheduler.schedule(1_000, task)).toBe(true);
    expect(scheduler.schedule(10, task)).toBe(false);
    vi.advanceTimersByTime(1_000);
    expect(task).toHaveBeenCalledTimes(1);
    expect(scheduler.pending).toBe(false);
  });

  it("Given a pending timer When cancelled Then the task never runs and a new one can be scheduled", () => {
    const scheduler = new ReconnectScheduler();
    const task = vi.fn();
    scheduler.schedule(1_000, task);
    scheduler.cancel();
    vi.advanceTimersByTime(5_000);
    expect(task).not.toHaveBeenCalled();
    expect(scheduler.schedule(1, task)).toBe(true);
  });
});
