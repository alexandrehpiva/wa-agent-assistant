/**
 * Real `amesh` port: calls the `amesh routine list|add|rm` binary without a shell, with arguments as a list, a time
 * limit and only the subcommands the CLI has (`add`, `list`, `rm`; there is no edit or pause). Name, cron and id are
 * checked before the call. The routine's command goes as ONE argument (`--shell <command>`), copied from the template.
 */
import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { AMESH_TIMEOUT_MS, ROUTINE_TASK_KINDS } from "./constants.js";
import type { AmeshPort, AmeshRoutine, NewRoutine, RoutineTask } from "./schedule.js";

export interface ProcessResult {
  stdout: string;
  stderr: string;
}

/** Runs a program (no shell). Throws on a non-zero exit or a timeout. */
export type ProcessRunner = (
  file: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<ProcessResult>;

export const runProcess: ProcessRunner = (file, args, timeoutMs) =>
  new Promise((resolve, reject) => {
    execFile(file, [...args], { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr || error.message).trim();
        reject(new Error(detail.length > 0 ? detail : "amesh failed"));
        return;
      }
      resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CRON = /^[0-9*/,\- ]{5,60}$/;
const ID = /^[A-Za-z0-9-]{8,64}$/;

/** Where to look for `amesh` (launchd has a minimal PATH): the user's directory, Homebrew and the PATH. */
export function ameshCandidates(home: string, pathEnv: string | undefined): string[] {
  return [
    join(home, ".local", "bin", "amesh"),
    "/opt/homebrew/bin/amesh",
    "/usr/local/bin/amesh",
    ...(pathEnv ?? "")
      .split(delimiter)
      .filter((dir) => dir.length > 0)
      .map((dir) => join(dir, "amesh")),
  ];
}

export async function resolveAmeshCommand(
  home: string,
  pathEnv: string | undefined,
  exists: (path: string) => Promise<boolean> = (path) =>
    access(path).then(
      () => true,
      () => false,
    ),
): Promise<string | null> {
  for (const candidate of ameshCandidates(home, pathEnv)) if (await exists(candidate)) return candidate;
  return null;
}

function asRoutine(raw: unknown): AmeshRoutine | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const task = r.task as Record<string, unknown> | undefined;
  if (typeof r.id !== "string" || typeof r.name !== "string" || typeof r.cron !== "string") return null;
  if (!task || !(ROUTINE_TASK_KINDS as readonly unknown[]).includes(task.kind)) return null;
  const catchUp = r.catch_up;
  const parsed: RoutineTask = { kind: task.kind as RoutineTask["kind"] };
  if (typeof task.command === "string") parsed.command = task.command;
  if (typeof task.prompt === "string") parsed.prompt = task.prompt;
  if (typeof task.cwd === "string") parsed.cwd = task.cwd;
  return {
    id: r.id,
    name: r.name,
    cron: r.cron,
    enabled: r.enabled !== false,
    overlap: typeof r.overlap === "string" ? r.overlap : null,
    catch_up: typeof catchUp === "string" ? catchUp : false,
    task: parsed,
  };
}

/** Arguments of `amesh routine add` for a new routine (only flags the CLI documents). */
export function addArgs(routine: NewRoutine): string[] {
  const { task } = routine;
  const body = task.kind === "shell" ? ["--shell", task.command ?? ""] : ["--prompt", task.prompt ?? ""];
  return [
    "routine",
    "add",
    routine.name,
    "--cron",
    routine.cron,
    ...body,
    ...(task.cwd ? ["--cwd", task.cwd] : []),
    ...(routine.overlap ? ["--overlap", routine.overlap] : []),
    ...(routine.catchUp ? ["--catch-up"] : []),
    ...(routine.enabled ? [] : ["--disabled"]),
    "--json",
  ];
}

export function createAmeshPort(deps: {
  command: () => Promise<string | null>;
  run?: ProcessRunner;
}): AmeshPort {
  const run = deps.run ?? runProcess;
  const call = async (args: readonly string[]): Promise<ProcessResult> => {
    const command = await deps.command();
    if (command === null) throw new Error("amesh not found");
    return run(command, args, AMESH_TIMEOUT_MS);
  };
  return {
    async list() {
      const { stdout } = await call(["routine", "list", "--json"]);
      const parsed: unknown = JSON.parse(stdout);
      if (!Array.isArray(parsed)) throw new Error("unexpected amesh output");
      return parsed.map(asRoutine).filter((r): r is AmeshRoutine => r !== null);
    },
    async add(routine) {
      if (!NAME.test(routine.name) || !CRON.test(routine.cron)) throw new Error("invalid routine");
      await call(addArgs(routine));
    },
    async remove(id) {
      if (!ID.test(id)) throw new Error("invalid routine id");
      await call(["routine", "rm", id]);
    },
  };
}
