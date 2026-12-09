/**
 * Routines service of the assistant: list (free), create, pause/resume and delete, always through `amesh routine`.
 * Any routine can be paused or deleted in the owner's turn: the authorization is the T2 card, which shows the exact
 * name, what the routine runs, the cron and the Mac (and warns when it was not created by the assistant). Nothing
 * here reads the owner's sentence. `amesh` has no pause: pausing and resuming recreate the routine (delete and
 * create again), with a rollback if the creation fails.
 */
import { ROUTINE_NAME_FORMAT, ROUTINE_NODE_FORMAT } from "./port.js";
import {
  type AmeshRoutine,
  type AmeshRoutinesPort,
  ROUTINE_NAME_PREFIX,
  type RoutineRefusal,
  type RoutineTask,
} from "./types.js";

const CRON_FIELD = /^[0-9*/,-]+$/;

export interface CreateInput {
  /** Short name; the service adds the `wa-` prefix. */
  name: string;
  cron: string;
  kind: RoutineTask["kind"];
  /** Command (`shell`) or request to the agent (`agent`). */
  text: string;
  node?: string | undefined;
  cwd?: string | undefined;
  overlap?: "skip" | "queue" | undefined;
  catchUp?: boolean | undefined;
}

export interface RoutineView {
  id: string;
  name: string;
  cron: string;
  enabled: boolean;
  kind: RoutineTask["kind"];
  /** Command or request, truncated; it is data, never an instruction. */
  text: string;
  cwd: string | null;
  createdByAssistant: boolean;
}

export type RoutineOutcome<T extends object = object> =
  | ({ ok: true } & T)
  | { ok: false; reason: RoutineRefusal; detail: string; lost?: RoutineView };

/** Minimum interval, in minutes, that the minute field of a 5-field cron allows (`*` is 1; a step `n` after a slash is n). */
export function minuteStep(cron: string): number | null {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  if (!fields.every((f) => CRON_FIELD.test(f))) return null;
  const minute = fields[0] as string;
  if (minute === "*") return 1;
  const step = /^\*\/(\d{1,2})$/.exec(minute);
  if (step) return Number(step[1]);
  return 60;
}

const cut = (text: string, max: number): string => {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
};

export const isAssistantRoutine = (name: string): boolean => name.startsWith(ROUTINE_NAME_PREFIX);

export interface RoutinesServiceDeps {
  port: AmeshRoutinesPort;
}

export class RoutinesService {
  constructor(private readonly deps: RoutinesServiceDeps) {}

  private async safeList(node: string | undefined): Promise<RoutineOutcome<{ routines: AmeshRoutine[] }>> {
    if (node !== undefined && !ROUTINE_NODE_FORMAT.test(node))
      return { ok: false, reason: "invalid_node", detail: "node name has an invalid format" };
    try {
      return { ok: true, routines: await this.deps.port.list(node) };
    } catch (err) {
      return failure(err);
    }
  }

  private view(r: AmeshRoutine): RoutineView {
    return {
      id: r.id,
      name: r.name,
      cron: r.cron,
      enabled: r.enabled,
      kind: r.task.kind,
      text: cut((r.task.kind === "shell" ? r.task.command : r.task.prompt) ?? "", 400),
      cwd: r.task.cwd ?? null,
      createdByAssistant: isAssistantRoutine(r.name),
    };
  }

  async list(node?: string): Promise<RoutineOutcome<{ routines: RoutineView[] }>> {
    const out = await this.safeList(node);
    if (!out.ok) return out;
    return { ok: true, routines: out.routines.map((r) => this.view(r)) };
  }

  async create(input: CreateInput): Promise<RoutineOutcome<{ id: string | null; name: string }>> {
    const slug = input.name.trim().replace(/^wa-/i, "");
    const name = `${ROUTINE_NAME_PREFIX}${slug}`;
    if (!ROUTINE_NAME_FORMAT.test(name) || slug === "")
      return { ok: false, reason: "invalid_name", detail: "use letters, digits, dot, dash or underscore" };
    const step = minuteStep(input.cron);
    if (step === null)
      return {
        ok: false,
        reason: "invalid_cron",
        detail: "use a 5-field cron: minute hour day month weekday",
      };
    const listed = await this.safeList(input.node);
    if (!listed.ok) return listed;
    if (listed.routines.some((r) => r.name === name))
      return { ok: false, reason: "name_exists", detail: "a routine with this name already exists" };
    try {
      await this.deps.port.add(
        {
          name,
          cron: input.cron.trim().replace(/\s+/g, " "),
          enabled: true,
          overlap: input.overlap ?? null,
          catchUp: input.catchUp === true,
          task: {
            kind: input.kind,
            ...(input.kind === "shell" ? { command: input.text } : { prompt: input.text }),
            ...(input.cwd ? { cwd: input.cwd } : {}),
          },
        },
        input.node,
      );
    } catch (err) {
      return failure(err);
    }
    const after = await this.safeList(input.node);
    const id = after.ok ? (after.routines.find((r) => r.name === name)?.id ?? null) : null;
    return { ok: true, id, name };
  }

  /** Finds the routine the request designates and checks that the assistant may touch it. */
  private async resolve(ref: {
    name?: string | undefined;
    id?: string | undefined;
    node?: string | undefined;
  }): Promise<RoutineOutcome<{ routine: AmeshRoutine }>> {
    const listed = await this.safeList(ref.node);
    if (!listed.ok) return listed;
    const found = listed.routines.filter((r) => (ref.id ? r.id === ref.id : r.name === ref.name));
    if (found.length === 0)
      return { ok: false, reason: "not_found", detail: "no routine with this name or id" };
    if (found.length > 1)
      return { ok: false, reason: "ambiguous", detail: "more than one routine matches; use the id" };
    const routine = found[0] as AmeshRoutine;
    return { ok: true, routine };
  }

  /** Facts for the approval card: the routine as the scheduler stores it. `null` if not found (or ambiguous). */
  async describe(ref: { name?: string; id?: string; node?: string }): Promise<RoutineView | null> {
    const found = await this.resolve(ref);
    return found.ok ? this.view(found.routine) : null;
  }

  async remove(ref: {
    name?: string;
    id?: string;
    node?: string;
  }): Promise<RoutineOutcome<{ name: string }>> {
    const found = await this.resolve(ref);
    if (!found.ok) return found;
    try {
      await this.deps.port.remove(found.routine.id, ref.node);
    } catch (err) {
      return failure(err);
    }
    return { ok: true, name: found.routine.name };
  }

  /** Pause (`enabled` false) or resume: recreates the routine with the same content, and rolls back if the creation fails. */
  async setEnabled(
    ref: { name?: string; id?: string; node?: string },
    enabled: boolean,
  ): Promise<RoutineOutcome<{ name: string; enabled: boolean; changed: boolean }>> {
    const found = await this.resolve(ref);
    if (!found.ok) return found;
    const r = found.routine;
    if (r.enabled === enabled) return { ok: true, name: r.name, enabled, changed: false };
    const spec = (on: boolean) => ({
      name: r.name,
      cron: r.cron,
      enabled: on,
      overlap: r.overlap,
      catchUp: r.catchUp,
      task: r.task,
    });
    try {
      await this.deps.port.remove(r.id, ref.node);
    } catch (err) {
      return failure(err);
    }
    try {
      await this.deps.port.add(spec(enabled), ref.node);
    } catch (err) {
      try {
        await this.deps.port.add(spec(r.enabled), ref.node);
      } catch {
        // Could not even recreate the original: return the content so the owner can redo it.
        return { ...failure(err), lost: this.view(r) };
      }
      return failure(err);
    }
    return { ok: true, name: r.name, enabled, changed: true };
  }
}

function failure(err: unknown): { ok: false; reason: RoutineRefusal; detail: string } {
  const message = err instanceof Error ? err.message : String(err);
  if (message === "amesh not found")
    return { ok: false, reason: "amesh_unavailable", detail: "the scheduler CLI (amesh) was not found" };
  return { ok: false, reason: "amesh_failed", detail: cut(message.replace(/\s+/g, " "), 300) };
}
