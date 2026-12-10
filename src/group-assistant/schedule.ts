/**
 * Scheduling tool of the group assistant. The model only REQUESTS a change (a one-line JSON in its reply); the daemon
 * validates and applies it through `amesh routine`, and only on the routines listed in the group's `schedules` and on
 * the copies it created itself (prefix `group-search-`). The routine's command never changes: every copy carries the
 * same command, directory, overlap mode and catch-up setting as the original.
 *
 * `amesh routine` cannot edit or pause (only `add`, `list`, `rm` and `run`). So the schedule is a set of "slots" of one
 * daily fire each (`M H * * *`): the original routine is one slot and each copy is another, named
 * `group-search-HHMM-<routine>`. Changing the schedule means reconciling the desired set with the existing one: create
 * what is missing, delete what is left over, and roll everything back if a step fails. A routine whose cron is not a
 * simple daily fire is only listed, never changed. Pausing and resuming recreate the slot with or without `--disabled`.
 */

import { t } from "../i18n/index.js";
import {
  MAX_DAILY_FIRES,
  type ROUTINE_TASK_KINDS,
  SCHEDULE_OPS,
  SCHEDULE_ROUTINE_PREFIX,
  type ScheduleDenial,
  type ScheduleOp,
} from "./constants.js";
import type { GroupStore } from "./store.js";

export interface RoutineTask {
  kind: (typeof ROUTINE_TASK_KINDS)[number];
  command?: string;
  prompt?: string;
  cwd?: string;
}

/** A routine as `amesh routine list --json` returns it (only the fields the assistant needs). */
export interface AmeshRoutine {
  id: string;
  name: string;
  cron: string;
  enabled: boolean;
  overlap?: string | null;
  catch_up?: string | false | null;
  task: RoutineTask;
}

export interface NewRoutine {
  name: string;
  cron: string;
  enabled: boolean;
  overlap: string | null;
  catchUp: boolean;
  task: RoutineTask;
}

export interface AmeshPort {
  list(): Promise<AmeshRoutine[]>;
  add(routine: NewRoutine): Promise<void>;
  remove(id: string): Promise<void>;
}

/** A slot: one daily fire at `time`, enabled or disabled. */
export interface Slot {
  time: string;
  enabled: boolean;
  record: AmeshRoutine;
  /** `true` for the original routine; `false` for a copy created by the assistant. */
  original: boolean;
}

export interface ScheduleView {
  routine: string;
  found: boolean;
  slots: { time: string; enabled: boolean; original: boolean }[];
  /** Some routine of the set has a cron that is not a simple daily fire: the assistant only lists it. */
  editable: boolean;
}

export interface ScheduleRequest {
  op: ScheduleOp;
  routine: string;
  times: string[];
}

/** A slot as the undo keeps it: the time and whether it was enabled. */
export interface SlotState {
  time: string;
  enabled: boolean;
}

export type ScheduleResult =
  | {
      ok: true;
      routine: string;
      op: ScheduleOp;
      before: string;
      after: string;
      /** The slots before the change, in the form `ScheduleController.restore` accepts. */
      previous: SlotState[];
    }
  | { ok: false; routine: string; op: ScheduleOp; reason: ScheduleDenial; detail: string };

const DAILY_CRON = /^(\d{1,2}) (\d{1,2}) \* \* \*$/;
const TIME = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const CLONE_NAME = new RegExp(`^${SCHEDULE_ROUTINE_PREFIX}(\\d{4})-(.+)$`);

const pad = (n: number): string => String(n).padStart(2, "0");

/** `"8:5"` is invalid; `"8:05"` and `"08:05"` become `"08:05"`. `null` if it is not a valid time. */
export function normalizeTime(value: string): string | null {
  const match = TIME.exec(value.trim());
  return match ? `${pad(Number(match[1]))}:${match[2]}` : null;
}

/** Time of a `M H * * *` cron, or `null` if it is anything else (several times, weekdays, intervals). */
export function dailyTime(cron: string): string | null {
  const match = DAILY_CRON.exec(cron.trim());
  if (!match) return null;
  const minute = Number(match[1]);
  const hour = Number(match[2]);
  return hour <= 23 && minute <= 59 ? `${pad(hour)}:${pad(minute)}` : null;
}

export function cronOf(time: string): string {
  const [hour = "0", minute = "0"] = time.split(":");
  return `${Number(minute)} ${Number(hour)} * * *`;
}

export function cloneName(routine: string, time: string): string {
  return `${SCHEDULE_ROUTINE_PREFIX}${time.replace(":", "")}-${routine}`;
}

/** Which original routine a copy belongs to, or `null` if the name is not an assistant copy. */
export function cloneOf(name: string): string | null {
  return CLONE_NAME.exec(name)?.[2] ?? null;
}

function describeSlots(slots: readonly { time: string; enabled: boolean }[]): string {
  if (slots.length === 0) return t("groupAssistant.schedule.noSchedule");
  const times = [...slots].sort((a, b) => a.time.localeCompare(b.time));
  const paused = times.every((s) => !s.enabled);
  const list = times
    .map((s) => (s.enabled || paused ? s.time : t("groupAssistant.schedule.slotOff", { time: s.time })))
    .join(", ");
  return paused ? t("groupAssistant.schedule.slotsPaused", { list }) : list;
}

interface Template {
  task: RoutineTask;
  overlap: string | null;
  catchUp: boolean;
}

function templateOf(record: AmeshRoutine): Template {
  return {
    task: { ...record.task },
    overlap: typeof record.overlap === "string" ? record.overlap : null,
    catchUp: typeof record.catch_up === "string",
  };
}

function newRoutineFrom(record: AmeshRoutine): NewRoutine {
  return { name: record.name, cron: record.cron, enabled: record.enabled, ...templateOf(record) };
}

type Step = { kind: "add"; spec: NewRoutine } | { kind: "remove"; record: AmeshRoutine };

interface Family {
  slots: Slot[];
  /** Routines of the set whose cron is not the simple format. */
  unsupported: AmeshRoutine[];
}

function familyOf(routine: string, records: readonly AmeshRoutine[]): Family {
  const slots: Slot[] = [];
  const unsupported: AmeshRoutine[] = [];
  for (const record of records) {
    const original = record.name === routine;
    if (!original && cloneOf(record.name) !== routine) continue;
    const time = dailyTime(record.cron);
    if (time === null) unsupported.push(record);
    else slots.push({ time, enabled: record.enabled, record, original });
  }
  return { slots, unsupported };
}

export interface ScheduleControllerDeps {
  amesh: AmeshPort;
  store: Pick<GroupStore, "template" | "saveTemplate">;
  now(): number;
}

export class ScheduleController {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: ScheduleControllerDeps) {}

  /** Read only: how the allowed routines are right now (goes into the model's context). */
  async describe(routines: readonly string[]): Promise<ScheduleView[]> {
    const records = await this.deps.amesh.list();
    return routines.map((routine) => {
      const family = familyOf(routine, records);
      return {
        routine,
        found: family.slots.length + family.unsupported.length > 0,
        slots: [...family.slots]
          .sort((a, b) => a.time.localeCompare(b.time))
          .map((s) => ({ time: s.time, enabled: s.enabled, original: s.original })),
        editable: family.unsupported.length === 0,
      };
    });
  }

  /** Applies a request. One at a time (the queue prevents two reconciliations at once). Never throws. */
  apply(allowed: readonly string[], request: ScheduleRequest): Promise<ScheduleResult> {
    const run = this.chain.then(() => this.applyNow(allowed, request));
    this.chain = run.catch(() => undefined);
    return run;
  }

  private deny(request: ScheduleRequest, reason: ScheduleDenial, detail: string): ScheduleResult {
    return { ok: false, routine: request.routine, op: request.op, reason, detail };
  }

  /**
   * Puts the set of slots back exactly to the saved state (the undo of an owner notice). It goes through the same
   * checks as `apply` (allowed routine, template, simple cron, fire cap), in the same queue.
   */
  restore(allowed: readonly string[], routine: string, slots: readonly SlotState[]): Promise<ScheduleResult> {
    const request: ScheduleRequest = { op: "set_times", routine, times: [] };
    const run = this.chain.then(() => this.reconcile(allowed, request, () => [...slots]));
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async applyNow(allowed: readonly string[], request: ScheduleRequest): Promise<ScheduleResult> {
    const { op } = request;
    const times: string[] = [];
    if ((SCHEDULE_OPS as readonly string[]).includes(op) && allowed.includes(request.routine)) {
      for (const raw of request.times) {
        const time = normalizeTime(raw);
        if (time === null) return this.deny(request, "invalid_time", `invalid time: ${raw.slice(0, 20)}`);
        if (!times.includes(time)) times.push(time);
      }
      if ((op === "set_times" || op === "add") && times.length === 0) {
        return this.deny(request, "no_times", "the time is missing");
      }
    }
    return this.reconcile(allowed, request, (current, paused) => {
      if (op === "set_times") return times.map((time) => ({ time, enabled: !paused }));
      if (op === "add") {
        const extra = times.filter((time) => !current.some((s) => s.time === time));
        return [...current, ...extra.map((time) => ({ time, enabled: !paused }))];
      }
      return current.map((s) => ({ time: s.time, enabled: op === "resume" }));
    });
  }

  /** Reads the current set, computes the desired one with `desiredOf` and applies the difference (or denies, touching nothing). */
  private async reconcile(
    allowed: readonly string[],
    request: ScheduleRequest,
    desiredOf: (current: SlotState[], paused: boolean) => SlotState[],
  ): Promise<ScheduleResult> {
    const { routine, op } = request;
    if (!(SCHEDULE_OPS as readonly string[]).includes(op) || !allowed.includes(routine)) {
      return this.deny(request, "routine_not_allowed", "that routine is not allowed for the assistant");
    }
    let records: AmeshRoutine[];
    try {
      records = await this.deps.amesh.list();
    } catch (error) {
      return this.deny(request, "amesh_failed", errorText(error));
    }
    const family = familyOf(routine, records);
    if (family.unsupported.length > 0) {
      return this.deny(request, "cron_not_simple", "that routine does not run on a simple daily time");
    }
    const template = this.resolveTemplate(routine, family);
    if (template === null)
      return this.deny(request, "template_missing", "could not find the routine or its template");

    const paused = family.slots.length > 0 && family.slots.every((s) => !s.enabled);
    const current = family.slots.map((s) => ({ time: s.time, enabled: s.enabled }));
    const desired = desiredOf(current, paused);

    if (desired.length > MAX_DAILY_FIRES) {
      return this.deny(request, "too_many_per_day", `at most ${MAX_DAILY_FIRES} fires per day`);
    }
    const key = (list: readonly { time: string; enabled: boolean }[]): string =>
      [...list]
        .map((s) => `${s.time}/${s.enabled}`)
        .sort()
        .join(",");
    if (key(current) === key(desired))
      return this.deny(request, "nothing_to_change", "it was already like that");

    const steps = this.plan(routine, family.slots, desired, template);
    const before = describeSlots(current);
    try {
      await this.execute(steps);
    } catch (error) {
      if (error instanceof PartialUndoError) return this.deny(request, "partial", errorText(error.cause));
      return this.deny(request, "amesh_failed", errorText(error));
    }
    return { ok: true, routine, op, before, after: describeSlots(desired), previous: current };
  }

  /** Template: the original routine (and saves it), else a copy, else the one saved earlier. */
  private resolveTemplate(routine: string, family: Family): Template | null {
    const original = family.slots.find((s) => s.original);
    if (original) {
      const template = templateOf(original.record);
      this.deps.store.saveTemplate(routine, JSON.stringify(template), this.deps.now());
      return template;
    }
    const copy = family.slots[0];
    if (copy) return templateOf(copy.record);
    const saved = this.deps.store.template(routine);
    if (saved === null) return null;
    try {
      return JSON.parse(saved) as Template;
    } catch {
      return null;
    }
  }

  /** Steps in a safe order: create what does not conflict, swap what has the same name, and finally delete what is left. */
  private plan(
    routine: string,
    current: readonly Slot[],
    desired: readonly { time: string; enabled: boolean }[],
    template: Template,
  ): Step[] {
    const keep = (time: string, enabled: boolean): boolean =>
      current.some((s) => s.time === time && s.enabled === enabled);
    const toAdd = desired.filter((d) => !keep(d.time, d.enabled));
    const toRemove = current.filter(
      (s) => !desired.some((d) => d.time === s.time && d.enabled === s.enabled),
    );
    const specOf = (time: string, enabled: boolean): NewRoutine => ({
      name: cloneName(routine, time),
      cron: cronOf(time),
      enabled,
      ...template,
    });
    const plain: Step[] = [];
    const swaps: Step[] = [];
    const swapped = new Set<string>();
    for (const slot of toAdd) {
      const spec = specOf(slot.time, slot.enabled);
      const clash = toRemove.find((s) => s.record.name === spec.name);
      if (clash) {
        swaps.push({ kind: "remove", record: clash.record }, { kind: "add", spec });
        swapped.add(clash.record.id);
      } else plain.push({ kind: "add", spec });
    }
    const rest: Step[] = toRemove
      .filter((s) => !swapped.has(s.record.id))
      .map((s) => ({ kind: "remove", record: s.record }));
    return [...plain, ...swaps, ...rest];
  }

  /**
   * Runs the steps; if one fails, undoes the ones already done (in reverse order) and rethrows. If the undo also fails,
   * throws `PartialUndoError` (the schedule may be half applied).
   */
  private async execute(steps: readonly Step[]): Promise<void> {
    const done: Step[] = [];
    try {
      for (const step of steps) {
        // An `add` that timed out may have created the routine: it goes into the undo (if it does not exist, that is a no-op).
        if (step.kind === "add") done.push(step);
        if (step.kind === "add") await this.deps.amesh.add(step.spec);
        else {
          await this.deps.amesh.remove(step.record.id);
          done.push(step);
        }
      }
    } catch (error) {
      const leftovers = await this.undo(done);
      if (leftovers > 0) throw new PartialUndoError(error, leftovers);
      throw error;
    }
  }

  /** Undoes what it can; returns how many steps could not be undone. */
  private async undo(done: readonly Step[]): Promise<number> {
    let leftovers = 0;
    for (const step of [...done].reverse()) {
      try {
        if (step.kind === "remove") await this.deps.amesh.add(newRoutineFrom(step.record));
        else {
          const found = (await this.deps.amesh.list()).find((r) => r.name === step.spec.name);
          if (found) await this.deps.amesh.remove(found.id);
        }
      } catch {
        leftovers += 1;
      }
    }
    return leftovers;
  }
}

/** The undo of a schedule change failed on `leftovers` steps: the real state must be checked. */
class PartialUndoError extends Error {
  constructor(
    override readonly cause: unknown,
    readonly leftovers: number,
  ) {
    super(`undo left ${leftovers} step(s) behind`);
  }
}

function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.split("\n")[0]?.slice(0, 200) ?? "unknown failure";
}

/** Short lines with the state of the routines, for the model's context. */
export function describeViews(views: readonly ScheduleView[]): string[] {
  return views.map((view) => {
    if (!view.found) return t("groupAssistant.schedule.viewNotFound", { routine: view.routine });
    const slots = describeSlots(view.slots);
    return view.editable
      ? t("groupAssistant.schedule.viewLine", { routine: view.routine, slots })
      : t("groupAssistant.schedule.viewLineReadOnly", { routine: view.routine, slots });
  });
}
