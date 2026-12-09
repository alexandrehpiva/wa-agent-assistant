/**
 * Routines scheduled through the chat. `wa` stores no routine: whoever schedules and fires them is the scheduler
 * (`amesh routine`). These types describe only what the assistant needs to see and ask for.
 */

/** Prefix of the names of routines the assistant creates: it is what tells them apart from the owner's. */
export const ROUTINE_NAME_PREFIX = "wa-";

/** What the routine does: `shell` runs a command; `agent` asks a Claude agent (`--prompt`). */
export const ROUTINE_TASK_KINDS = ["shell", "agent"] as const;
export type RoutineTaskKind = (typeof ROUTINE_TASK_KINDS)[number];

/** Stable refusal reasons, for the model and for the tests. */
export const ROUTINE_REFUSALS = [
  "not_owner_turn",
  "invalid_name",
  "invalid_cron",
  "invalid_node",
  "name_exists",
  "not_found",
  "ambiguous",
  "amesh_failed",
  "amesh_unavailable",
] as const;
export type RoutineRefusal = (typeof ROUTINE_REFUSALS)[number];

export interface RoutineTask {
  kind: RoutineTaskKind;
  command?: string;
  prompt?: string;
  cwd?: string;
}

/** A routine as `amesh routine list --json` returns it. */
export interface AmeshRoutine {
  id: string;
  name: string;
  cron: string;
  enabled: boolean;
  overlap: string | null;
  catchUp: boolean;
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

/** `amesh` port: `node` absent = this Mac. Tests use a double; nothing real is created or deleted. */
export interface AmeshRoutinesPort {
  list(node?: string): Promise<AmeshRoutine[]>;
  add(routine: NewRoutine, node?: string): Promise<void>;
  remove(id: string, node?: string): Promise<void>;
}
