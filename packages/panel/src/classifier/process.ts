/** Runs a command with the content on stdin and a deadline; on timeout the whole process group is killed. */
import { spawn } from "node:child_process";

export interface RunResult {
  stdout: string;
  stderr: string;
  /** Exit code, or null when the process ended by a signal. */
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
}

const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

export class CommandStartError extends Error {
  constructor(command: string, detail: string) {
    super(`Could not start the classifier command "${command}": ${detail}`);
    this.name = "CommandStartError";
  }
}

export function runCommand(input: {
  command: string;
  args: string[];
  stdin: string;
  timeoutMs: number;
}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    // `detached` makes the child the leader of its own process group, so the timeout can end its children too.
    const child = spawn(input.command, input.args, { stdio: ["pipe", "pipe", "pipe"], detached: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let timedOut = false;

    const killGroup = () => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // The group is already gone.
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, input.timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      outBytes += chunk.length;
      if (outBytes > MAX_OUTPUT_BYTES) killGroup();
      else out.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (err.reduce((sum, part) => sum + part.length, 0) < 64 * 1024) err.push(chunk);
    });
    // The child may exit before reading everything (EPIPE); the exit code tells what happened.
    child.stdin.on("error", () => undefined);
    child.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(new CommandStartError(input.command, error.code ?? error.message));
    });
    child.on("close", (exitCode, signal) => {
      clearTimeout(timer);
      resolve({
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        exitCode,
        signal,
        timedOut,
      });
    });
    child.stdin.end(input.stdin);
  });
}
