import { describe, expect, it } from "vitest";
import {
  ConnectionWatchdog,
  parseWatchdogCarry,
  RESTART_AFTER_CAP_MS,
  watchdogNotice,
} from "../../src/daemon/connection-watchdog.js";

/**
 * WhatsApp can start refusing (405) the version stored by the driver, which leaves the daemon alive and silent
 * without WhatsApp. The watchdog warns on the Mac and restarts the process when the outage does not resolve itself.
 */
const MIN = 60_000;
const opts = { notifyAfterMs: 3 * MIN, renotifyEveryMs: 60 * MIN, restartAfterMs: 10 * MIN };
const kinds = (w: ConnectionWatchdog, state: Parameters<ConnectionWatchdog["tick"]>[0], at: number) =>
  w.tick(state, "status_405", at).map((a) => a.kind);

describe("connection watchdog", () => {
  it("Given the connection comes up quickly, when ticks run, then nothing is reported", () => {
    const w = new ConnectionWatchdog(opts, 0);
    expect(kinds(w, "connecting", 1_000)).toEqual([]);
    expect(kinds(w, "connected", 2_000)).toEqual([]);
    expect(kinds(w, "connected", 60 * MIN)).toEqual([]);
  });

  it("Given WhatsApp drops and keeps refusing, when 3 then 10 minutes pass, then it warns and then restarts once", () => {
    const w = new ConnectionWatchdog(opts, 0);
    w.tick("connected", undefined, 1_000);
    const t0 = 2 * MIN;
    expect(kinds(w, "reconnecting", t0)).toEqual([]);
    expect(kinds(w, "reconnecting", t0 + 3 * MIN)).toEqual(["notify_down"]);
    expect(kinds(w, "reconnecting", t0 + 5 * MIN)).toEqual([]);
    expect(kinds(w, "reconnecting", t0 + 10 * MIN)).toEqual(["restart"]);
    expect(kinds(w, "reconnecting", t0 + 11 * MIN)).toEqual([]);
  });

  it("Given the connection returns after a warning, when it is up, then the owner is told it is back", () => {
    const w = new ConnectionWatchdog(opts, 0);
    w.tick("reconnecting", undefined, 4 * MIN);
    const back = w.tick("connected", undefined, 5 * MIN);
    expect(back).toEqual([{ kind: "notify_up", downForMs: 5 * MIN }]);
  });

  it("Given the phone was unlinked, when it stays logged out, then it only warns (a restart would not help)", () => {
    const w = new ConnectionWatchdog(opts, 0);
    expect(kinds(w, "logged_out", 4 * MIN)).toEqual(["notify_down"]);
    expect(kinds(w, "logged_out", 30 * MIN)).toEqual([]);
    expect(kinds(w, "logged_out", 64 * MIN)).toEqual(["notify_down"]);
  });

  it("Given another device took the session, when it is stopped, then it never restarts", () => {
    const w = new ConnectionWatchdog(opts, 0);
    expect(kinds(w, "stopped", 4 * MIN)).toEqual(["notify_down"]);
    expect(kinds(w, "stopped", 120 * MIN)).toEqual(["notify_down"]);
  });

  it("Given a restart did not fix it, when the next process inherits the state, then it does not warn again and waits twice as long", () => {
    const first = new ConnectionWatchdog(opts, 0);
    first.tick("reconnecting", undefined, 3 * MIN);
    first.tick("reconnecting", undefined, 10 * MIN);
    const carry = parseWatchdogCarry(JSON.parse(JSON.stringify(first.carry(10 * MIN))), 10 * MIN + 5_000);
    expect(carry?.restarts).toBe(1);
    const second = new ConnectionWatchdog(opts, 10 * MIN + 5_000, carry);
    expect(second.restartAfterMs()).toBe(20 * MIN);
    expect(kinds(second, "connecting", 12 * MIN)).toEqual([]);
    expect(kinds(second, "reconnecting", 29 * MIN)).toEqual([]);
    expect(kinds(second, "reconnecting", 31 * MIN)).toEqual(["restart"]);
  });

  it("Given many restarts in a row, when the wait doubles, then it stops at one hour", () => {
    const w = new ConnectionWatchdog(opts, 0, {
      downSince: 0,
      lastNotifiedAt: null,
      restarts: 10,
      savedAt: 0,
    });
    expect(w.restartAfterMs()).toBe(RESTART_AFTER_CAP_MS);
  });

  it("Given a stale or broken saved state, when it is read, then it is ignored", () => {
    expect(
      parseWatchdogCarry({ downSince: 0, lastNotifiedAt: null, restarts: 1, savedAt: 0 }, 3 * 60 * MIN),
    ).toBeNull();
    expect(parseWatchdogCarry({ downSince: "x" }, 0)).toBeNull();
    expect(parseWatchdogCarry(null, 0)).toBeNull();
  });

  it("Given each action, when the Mac notice is built, then it says how long and what happens next", () => {
    expect(
      watchdogNotice({
        kind: "notify_down",
        downForMs: 14 * 60 * MIN,
        state: "reconnecting",
        reason: "status_405",
      }).body,
    ).toContain("No WhatsApp for 14 h");
    expect(
      watchdogNotice({ kind: "notify_down", downForMs: 5 * MIN, state: "logged_out", reason: undefined })
        .body,
    ).toContain("wa login");
    expect(watchdogNotice({ kind: "notify_up", downForMs: 12 * MIN }).title).toBe(
      "WhatsApp assistant back online",
    );
  });
});
