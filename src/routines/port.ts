/**
 * Real port of `amesh routine list|add|rm`: no shell, arguments as a list, a time limit, and name, cron, id and node
 * checked before the call. Only the subcommands the CLI has (`add`, `list`, `rm`); there is no edit or pause.
 */
import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { delimiter, join } from "node:path";
import {
  type AmeshRoutine,
  type AmeshRoutinesPort,
  type NewRoutine,
  ROUTINE_TASK_KINDS,
  type RoutineTask,
} from "./types.js";

export const AMESH_TIMEOUT_MS = 20_000;

export type ProcessRunner = (
  file: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<{ stdout: string; stderr: string }>;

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

export const ROUTINE_NAME_FORMAT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const ROUTINE_NODE_FORMAT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CRON_FORMAT = /^[0-9*/,\- ]{5,60}$/;
const ID_FORMAT = /^[A-Za-z0-9-]{8,64}$/;

/** Where to look for `amesh` (launchd has a minimal PATH). */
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
  exists: (path: string) => Promise<boolean> = (p) =>
    access(p).then(
      () => true,
      () => false,
    ),
): Promise<string | null> {
  for (const candidate of ameshCandidates(home, pathEnv)) if (await exists(candidate)) return candidate;
  return null;
}

export function parseRoutine(raw: unknown): AmeshRoutine | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const task = r.task as Record<string, unknown> | undefined;
  if (typeof r.id !== "string" || typeof r.name !== "string" || typeof r.cron !== "string") return null;
  if (!task || !(ROUTINE_TASK_KINDS as readonly unknown[]).includes(task.kind)) return null;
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
    catchUp: r.catch_up !== undefined && r.catch_up !== null && r.catch_up !== false,
    task: parsed,
  };
}

export function addArgs(routine: NewRoutine, node?: string): string[] {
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
    ...(node ? ["--node", node] : []),
    "--json",
  ];
}

export function createAmeshRoutinesPort(deps: {
  command: () => Promise<string | null>;
  run?: ProcessRunner;
}): AmeshRoutinesPort {
  const run = deps.run ?? runProcess;
  const call = async (args: readonly string[]): Promise<string> => {
    const command = await deps.command();
    if (command === null) throw new Error("amesh not found");
    return (await run(command, args, AMESH_TIMEOUT_MS)).stdout;
  };
  const checkNode = (node: string | undefined): void => {
    if (node !== undefined && !ROUTINE_NODE_FORMAT.test(node)) throw new Error("invalid node");
  };
  return {
    async list(node) {
      checkNode(node);
      const stdout = await call(["routine", "list", "--json", ...(node ? ["--node", node] : [])]);
      const parsed: unknown = JSON.parse(stdout);
      if (!Array.isArray(parsed)) throw new Error("unexpected amesh output");
      return parsed.map(parseRoutine).filter((r): r is AmeshRoutine => r !== null);
    },
    async add(routine, node) {
      checkNode(node);
      if (!ROUTINE_NAME_FORMAT.test(routine.name) || !CRON_FORMAT.test(routine.cron))
        throw new Error("invalid routine");
      await call(addArgs(routine, node));
    },
    async remove(id, node) {
      checkNode(node);
      if (!ID_FORMAT.test(id)) throw new Error("invalid routine id");
      await call(["routine", "rm", id, ...(node ? ["--node", node] : [])]);
    },
  };
}
