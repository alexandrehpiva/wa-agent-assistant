/**
 * Subprocess fed through stdin whose output is read line by line. Sibling of `runProcess` in `src/audio/` (which has
 * neither stdin nor line reading): no shell, the child leads its own group (`detached`), the whole group is killed
 * on timeout, on abort, on an oversized line or when the reader gives up; stdout and stderr are bounded.
 *
 * The timeout is re-armable: the reader calls `arm(ms)` before waiting for each line (the speech worker uses one
 * deadline per part, proportional to its size).
 */
import { spawn } from "node:child_process";

export interface LineProcessOptions {
  /** Environment variables of the child (nothing beyond this is inherited). */
  env: NodeJS.ProcessEnv;
  cwd?: string;
  /** Written to the child's stdin, which is then closed. It is the only path of the text: it never goes in argv. */
  stdin: string;
  signal?: AbortSignal;
  /** Initial deadline until the first line (re-armable with `arm`). */
  timeoutMs: number;
  /** A line larger than this ends the child (`killedBy: "overflow"`). Default 64 KiB. */
  maxLineBytes?: number;
  /** Total stdout accepted. Default 1 MiB. */
  maxStdoutBytes?: number;
  /** stderr kept (for logging only; the excess is discarded). Default 64 KiB. */
  maxStderrBytes?: number;
}

export type LineProcessKill = "timeout" | "abort" | "overflow" | "closed";

export interface LineProcessExit {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  /** Why we ended the process, if we did. */
  killedBy: LineProcessKill | null;
  /** Failure to start (ENOENT, EACCES...). */
  spawnError: NodeJS.ErrnoException | null;
  /** Bounded stderr (never goes into a message). */
  stderr: string;
}

export interface LineProcess {
  readonly pid: number | undefined;
  /** Stdout lines (without the `\n`), in order; ends when stdout closes or the child is terminated. */
  lines(): AsyncGenerator<string, void, undefined>;
  /** Re-arms the deadline: the child is terminated if no new line arrives within `ms`. */
  arm(ms: number): void;
  /** Terminates the group (SIGTERM, then SIGKILL). */
  terminate(why: LineProcessKill): void;
  /** Resolves when the child has exited and the pipes have closed. Never rejects. */
  readonly exit: Promise<LineProcessExit>;
}

const KILL_GRACE_MS = 2000;
const DEFAULT_MAX_LINE = 64 * 1024;
const DEFAULT_MAX_STDOUT = 1024 * 1024;
const DEFAULT_MAX_STDERR = 64 * 1024;

function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal); // process group (the child is its leader via `detached`)
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // already exited
    }
  }
}

export function spawnLineProcess(
  command: string,
  args: readonly string[],
  options: LineProcessOptions,
): LineProcess {
  const maxLine = options.maxLineBytes ?? DEFAULT_MAX_LINE;
  const maxStdout = options.maxStdoutBytes ?? DEFAULT_MAX_STDOUT;
  const maxStderr = options.maxStderrBytes ?? DEFAULT_MAX_STDERR;

  const queue: string[] = [];
  let ended = false;
  let wake: (() => void) | null = null;
  const notify = () => {
    const w = wake;
    wake = null;
    w?.();
  };

  let killedBy: LineProcessKill | null = null;
  let spawnError: NodeJS.ErrnoException | null = null;
  let stderr = "";
  let stderrBytes = 0;
  let stdoutBytes = 0;
  let partial = Buffer.alloc(0);
  let timer: NodeJS.Timeout | undefined;
  let forceTimer: NodeJS.Timeout | undefined;

  const child = spawn(command, [...args], {
    shell: false,
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
    env: options.env,
    cwd: options.cwd,
  });

  const terminate = (why: LineProcessKill) => {
    if (killedBy) return;
    killedBy = why;
    if (timer) clearTimeout(timer);
    killGroup(child.pid, "SIGTERM");
    forceTimer = setTimeout(() => killGroup(child.pid, "SIGKILL"), KILL_GRACE_MS);
    forceTimer.unref();
    ended = true;
    notify();
  };
  const arm = (ms: number) => {
    if (timer) clearTimeout(timer);
    if (killedBy) return;
    timer = setTimeout(() => terminate("timeout"), ms);
  };
  arm(options.timeoutMs);

  const onAbort = () => terminate("abort");
  if (options.signal?.aborted) queueMicrotask(onAbort);
  else options.signal?.addEventListener("abort", onAbort, { once: true });

  child.stdout.on("data", (chunk: Buffer) => {
    if (killedBy) return;
    stdoutBytes += chunk.length;
    if (stdoutBytes > maxStdout) {
      terminate("overflow");
      return;
    }
    partial = Buffer.concat([partial, chunk]);
    for (let nl = partial.indexOf(10); nl >= 0; nl = partial.indexOf(10)) {
      queue.push(partial.subarray(0, nl).toString("utf8").replace(/\r$/, ""));
      partial = partial.subarray(nl + 1);
    }
    if (partial.length > maxLine) {
      terminate("overflow");
      return;
    }
    notify();
  });
  child.stdout.on("end", () => {
    if (!killedBy && partial.length > 0) queue.push(partial.toString("utf8"));
    partial = Buffer.alloc(0);
    ended = true;
    notify();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    if (stderrBytes >= maxStderr) return;
    stderrBytes += chunk.length;
    stderr += chunk.toString("utf8");
  });
  // The child may die before reading stdin (EPIPE): the end is handled by `close`.
  child.stdin.on("error", () => {});
  child.stdin.end(options.stdin);

  const exit = new Promise<LineProcessExit>((resolve) => {
    child.on("error", (error) => {
      spawnError = error;
    });
    child.on("close", (exitCode, signal) => {
      if (timer) clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      options.signal?.removeEventListener("abort", onAbort);
      // Garante que nenhum neto sobreviva ao fim do filho direto.
      killGroup(child.pid, "SIGKILL");
      ended = true;
      notify();
      resolve({ exitCode, signal, killedBy, spawnError, stderr: stderr.slice(0, maxStderr) });
    });
  });

  async function* lines(): AsyncGenerator<string, void, undefined> {
    try {
      while (true) {
        const line = queue.shift();
        if (line !== undefined) {
          yield line;
          continue;
        }
        if (ended || killedBy) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    } finally {
      // The reader gave up (break/throw) before the end: the child must not keep running on its own.
      if (!ended) terminate("closed");
    }
  }

  return {
    get pid() {
      return child.pid;
    },
    lines,
    arm,
    terminate,
    exit,
  };
}
