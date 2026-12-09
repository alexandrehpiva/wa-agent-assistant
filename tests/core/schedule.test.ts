import { describe, expect, it } from "vitest";
import { DueTimer, localParts, nextCronTime, parseCron } from "../../src/core/schedule.js";
import { FakeClock } from "../helpers/fake-clock.js";

const SP = "America/Sao_Paulo";
/** 2026-11-24 is a Tuesday. São Paulo has had no daylight saving time since 2019 (UTC-3). */
const at = (iso: string) => Date.parse(iso);

describe("shared cron", () => {
  it("Given weekdays at 18:00 in São Paulo, when asked after Tuesday 18:00, then the next one is Wednesday 18:00 local", () => {
    const spec = parseCron("0 18 * * 1-5");
    expect(nextCronTime(spec, at("2026-11-24T21:00:00Z"), SP)).toBe(at("2026-11-25T21:00:00Z"));
    expect(nextCronTime(spec, at("2026-11-24T20:59:00Z"), SP)).toBe(at("2026-11-24T21:00:00Z"));
  });

  it("Given Friday 17:30 weekly, when asked on Saturday, then it is next Friday", () => {
    const spec = parseCron("30 17 * * 5");
    const next = nextCronTime(spec, at("2026-11-28T12:00:00Z"), SP) as number;
    expect(next).toBe(at("2026-12-04T20:30:00Z"));
    expect(localParts(next, SP)).toMatchObject({ weekday: 5, hour: 17, minute: 30 });
  });

  it("Given steps, lists and 7 as Sunday, when parsed, then they expand like classic cron", () => {
    const spec = parseCron("*/15 8-18/5 1,15 * 7");
    expect([...spec.minutes]).toEqual([0, 15, 30, 45]);
    expect([...spec.hours]).toEqual([8, 13, 18]);
    expect([...spec.daysOfWeek]).toEqual([0]);
    // Both day of month and day of week are restricted: matching either one is enough (Sunday 29/11).
    expect(nextCronTime(spec, at("2026-11-24T12:00:00Z"), SP)).toBe(at("2026-11-29T11:00:00Z"));
  });

  it("Given an invalid or impossible expression, when parsed or computed, then it is refused or has no next time", () => {
    expect(() => parseCron("0 25 * * *")).toThrow(/out of range/);
    expect(() => parseCron("0 18 * *")).toThrow(/5 fields/);
    expect(() => parseCron("x 18 * * *")).toThrow(/invalid cron minute/);
    expect(nextCronTime(parseCron("0 0 31 2 *"), at("2026-11-24T00:00:00Z"), SP)).toBeNull();
  });
});

describe("due timer", () => {
  it("Given a due time three hours away and a 60 s cap, when armed, then it wakes after 60 s and can be re-armed", () => {
    const clock = new FakeClock(0);
    let woke = 0;
    const timer = new DueTimer(clock, 60_000, () => {
      woke += 1;
    });
    timer.arm(3 * 3_600_000);
    clock.advance(59_999);
    expect(woke).toBe(0);
    clock.advance(1);
    expect(woke).toBe(1);
    timer.arm(clock.now() + 10);
    timer.arm(null);
    clock.advance(120_000);
    expect(woke).toBe(1);
  });
});
