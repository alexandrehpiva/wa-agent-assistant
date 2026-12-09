import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { MAX_DAILY_FIRES, SCHEDULE_ROUTINE_PREFIX } from "../../src/group-assistant/constants.js";
import {
  cloneName,
  cloneOf,
  dailyTime,
  normalizeTime,
  ScheduleController,
  type ScheduleResult,
} from "../../src/group-assistant/schedule.js";
import { SqliteGroupStore } from "../../src/group-assistant/store.js";
import { baseRoutine, FakeAmesh, ROUTINE, ROUTINE_COMMAND } from "./helpers.js";

function rig(initial?: ConstructorParameters<typeof FakeAmesh>[0]) {
  const amesh = new FakeAmesh(initial);
  const store = new SqliteGroupStore(new DatabaseSync(":memory:") as never);
  const controller = new ScheduleController({ amesh, store, now: () => 1_800_000_000_000 });
  return { amesh, store, controller, allowed: [ROUTINE] };
}

const denial = (result: ScheduleResult): string => (result.ok ? "ok" : result.reason);

describe("schedule helpers", () => {
  it("given times in different shapes, when normalizing, then only HH:MM from 00:00 to 23:59 is valid", () => {
    expect(normalizeTime("8:05")).toBe("08:05");
    expect(normalizeTime("18:30")).toBe("18:30");
    expect(normalizeTime("24:00")).toBeNull();
    expect(normalizeTime("08:60")).toBeNull();
    expect(normalizeTime("8h")).toBeNull();
    expect(normalizeTime("08:00; rm -rf /")).toBeNull();
  });

  it("given crons, when reading the daily time, then only `M H * * *` counts", () => {
    expect(dailyTime("0 8 * * *")).toBe("08:00");
    expect(dailyTime("30 18 * * *")).toBe("18:30");
    expect(dailyTime("0 8,18 * * *")).toBeNull();
    expect(dailyTime("0 8 * * 1-5")).toBeNull();
    expect(dailyTime("*/5 * * * *")).toBeNull();
  });

  it("given a copy name, when reading it back, then it maps to its original routine", () => {
    const name = cloneName(ROUTINE, "18:30");
    expect(name).toBe(`${SCHEDULE_ROUTINE_PREFIX}1830-${ROUTINE}`);
    expect(cloneOf(name)).toBe(ROUTINE);
    expect(cloneOf("backup-diario")).toBeNull();
  });
});

describe("ScheduleController.apply", () => {
  it("given a routine that is not in the list, when asking to change it, then it is refused and amesh is untouched", async () => {
    const { amesh, controller } = rig([
      baseRoutine(),
      { id: "other-routine-id1", name: "backup", cron: "0 3 * * *" },
    ]);
    const result = await controller.apply([ROUTINE], {
      op: "set_times",
      routine: "backup",
      times: ["04:00"],
    });
    expect(denial(result)).toBe("routine_not_allowed");
    expect(amesh.calls).toEqual([]);
  });

  it("given invalid or missing times, when applying, then it is refused before touching amesh", async () => {
    const { amesh, controller, allowed } = rig();
    expect(
      denial(await controller.apply(allowed, { op: "set_times", routine: ROUTINE, times: ["25:00"] })),
    ).toBe("invalid_time");
    expect(denial(await controller.apply(allowed, { op: "add", routine: ROUTINE, times: [] }))).toBe(
      "no_times",
    );
    expect(amesh.calls).toEqual([]);
  });

  it("given an extra time, when adding, then a copy with the same command runs at that time and the original stays", async () => {
    const { amesh, controller, allowed } = rig();
    const result = await controller.apply(allowed, { op: "add", routine: ROUTINE, times: ["18:00"] });
    expect(result).toMatchObject({ ok: true, before: "08:00", after: "08:00, 18:00" });
    expect(amesh.crons()).toEqual(
      [`${cloneName(ROUTINE, "18:00")}|0 18 * * *|on`, `${ROUTINE}|0 8 * * *|on`].sort(),
    );
    const copy = amesh.routines.find((r) => r.name === cloneName(ROUTINE, "18:00"));
    expect(copy?.task).toEqual(baseRoutine().task);
    expect(copy?.overlap).toBe("skip");
    expect(copy?.catch_up).toBe("once");
  });

  it("given a new single time, when setting times, then the original is replaced by a copy and the command never changes", async () => {
    const { amesh, controller, allowed } = rig();
    const result = await controller.apply(allowed, { op: "set_times", routine: ROUTINE, times: ["9:00"] });
    expect(result).toMatchObject({ ok: true, before: "08:00", after: "09:00" });
    expect(amesh.crons()).toEqual([`${cloneName(ROUTINE, "09:00")}|0 9 * * *|on`]);
    expect(amesh.routines[0]?.task.command).toBe(ROUTINE_COMMAND);
    // The copy is added before the original is removed: there is never a moment without a schedule.
    expect(amesh.calls).toEqual([`add ${cloneName(ROUTINE, "09:00")} 0 9 * * *`, `rm ${ROUTINE}`]);
  });

  it("given the original was replaced earlier, when adding again, then the saved template still gives the same command", async () => {
    const { amesh, controller, allowed } = rig();
    await controller.apply(allowed, { op: "set_times", routine: ROUTINE, times: ["09:00"] });
    await controller.apply(allowed, { op: "add", routine: ROUTINE, times: ["20:00"] });
    expect(amesh.routines.map((r) => r.task.command)).toEqual([ROUTINE_COMMAND, ROUTINE_COMMAND]);
    expect(amesh.crons()).toHaveLength(2);
  });

  it(`given more than ${MAX_DAILY_FIRES} times a day, when applying, then it is refused`, async () => {
    const { amesh, controller, allowed } = rig();
    const seven = ["06:00", "08:00", "10:00", "12:00", "14:00", "16:00", "18:00"];
    expect(denial(await controller.apply(allowed, { op: "set_times", routine: ROUTINE, times: seven }))).toBe(
      "too_many_per_day",
    );
    const six = seven.slice(0, MAX_DAILY_FIRES);
    expect((await controller.apply(allowed, { op: "set_times", routine: ROUTINE, times: six })).ok).toBe(
      true,
    );
    expect(denial(await controller.apply(allowed, { op: "add", routine: ROUTINE, times: ["22:00"] }))).toBe(
      "too_many_per_day",
    );
    expect(amesh.routines.length).toBe(MAX_DAILY_FIRES);
  });

  it("given the same schedule, when applying, then nothing is changed", async () => {
    const { amesh, controller, allowed } = rig();
    expect(
      denial(await controller.apply(allowed, { op: "set_times", routine: ROUTINE, times: ["08:00"] })),
    ).toBe("nothing_to_change");
    expect(amesh.calls).toEqual([]);
  });

  it("given a routine with a cron that is not a simple daily time, when applying, then it is only listed", async () => {
    const { amesh, controller, allowed } = rig([{ ...baseRoutine(), cron: "0 8 * * 1-5" }]);
    expect(
      denial(await controller.apply(allowed, { op: "set_times", routine: ROUTINE, times: ["09:00"] })),
    ).toBe("cron_not_simple");
    expect(amesh.calls).toEqual([]);
    expect((await controller.describe(allowed))[0]).toMatchObject({ editable: false });
  });

  it("given a routine that does not exist anywhere, when applying, then it reports it could not find it", async () => {
    const { controller, allowed } = rig([]);
    expect(
      denial(await controller.apply(allowed, { op: "set_times", routine: ROUTINE, times: ["09:00"] })),
    ).toBe("template_missing");
  });

  it("given a pause and then a resume, when applying, then the slots are recreated disabled and enabled again", async () => {
    const { amesh, controller, allowed } = rig();
    const paused = await controller.apply(allowed, { op: "pause", routine: ROUTINE, times: [] });
    expect(paused).toMatchObject({ ok: true, after: "08:00 (paused)" });
    expect(amesh.crons()).toEqual([`${cloneName(ROUTINE, "08:00")}|0 8 * * *|off`]);
    expect(denial(await controller.apply(allowed, { op: "pause", routine: ROUTINE, times: [] }))).toBe(
      "nothing_to_change",
    );
    const resumed = await controller.apply(allowed, { op: "resume", routine: ROUTINE, times: [] });
    expect(resumed).toMatchObject({ ok: true, before: "08:00 (paused)", after: "08:00" });
    expect(amesh.crons()).toEqual([`${cloneName(ROUTINE, "08:00")}|0 8 * * *|on`]);
    expect(amesh.routines[0]?.task.command).toBe(ROUTINE_COMMAND);
  });

  it("given a failure while removing the original, when applying, then the new copy is undone and the original stays", async () => {
    const { amesh, controller, allowed } = rig();
    amesh.failOn = (call) => call === `rm ${ROUTINE}`;
    const result = await controller.apply(allowed, { op: "set_times", routine: ROUTINE, times: ["09:00"] });
    expect(denial(result)).toBe("amesh_failed");
    expect(amesh.crons()).toEqual([`${ROUTINE}|0 8 * * *|on`]);
  });

  it("given a failure while swapping a copy, when applying, then the removed copy is put back", async () => {
    const { amesh, controller, allowed } = rig();
    await controller.apply(allowed, { op: "add", routine: ROUTINE, times: ["18:00"] });
    await controller.apply(allowed, { op: "pause", routine: ROUTINE, times: [] });
    const before = amesh.crons();
    amesh.failOn = (call) => call.startsWith("add") && call.endsWith("0 18 * * *");
    const result = await controller.apply(allowed, { op: "resume", routine: ROUTINE, times: [] });
    expect(denial(result)).toBe("amesh_failed");
    expect(amesh.crons()).toEqual(before);
  });

  it("given a failure and the undo also fails, when applying, then the result is partial and says what is left", async () => {
    const { amesh, controller, allowed } = rig();
    amesh.failOn = (call) => call.startsWith("rm");
    const result = await controller.apply(allowed, { op: "set_times", routine: ROUTINE, times: ["09:00"] });
    expect(denial(result)).toBe("partial");
    expect(amesh.crons()).toHaveLength(2);
  });

  it("given a failure and a clean undo, when applying, then it is still amesh_failed with nothing changed", async () => {
    const { amesh, controller, allowed } = rig();
    amesh.failOn = (call) => call === `rm ${ROUTINE}`;
    const result = await controller.apply(allowed, { op: "set_times", routine: ROUTINE, times: ["09:00"] });
    expect(denial(result)).toBe("amesh_failed");
    expect(amesh.crons()).toEqual([`${ROUTINE}|0 8 * * *|on`]);
  });

  it("given concurrent requests, when applying, then they run one at a time", async () => {
    const { amesh, controller, allowed } = rig();
    const [a, b] = await Promise.all([
      controller.apply(allowed, { op: "add", routine: ROUTINE, times: ["12:00"] }),
      controller.apply(allowed, { op: "add", routine: ROUTINE, times: ["12:00"] }),
    ]);
    expect([a.ok, b.ok].sort()).toEqual([false, true]);
    expect(amesh.crons().filter((c) => c.includes("1200"))).toHaveLength(1);
  });
});
