/**
 * Subprocess execution without a shell, with a timeout that kills the whole process group, abort by signal
 * and bounded output. Used by the transcriber (which may spawn Python children).
 */
import { spawn } from "node:child_process";
import { processEnv } from "../core/env.js";

export interface RunProcessOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  /** Environment variables of the child (nothing beyond this is inherited). */
  env: NodeJS.ProcessEnv;
  /** Byte limit for stdout and for stderr each; the excess is discarded. */
  maxOutputBytes?: number;
  cwd?: string;
}

export interface RunProcessResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  /** Why we terminated the process, if we did. */
  killedBy: "timeout" | "abort" | null;
  /** Failure to start (ENOENT, EACCES...). */
  spawnError: NodeJS.ErrnoException | null;
}

const KILL_GRACE_MS = 2000;
const DEFAULT_MAX_OUTPUT = 4 * 1024 * 1024;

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

export function runProcess(
  command: string,
  args: readonly string[],
  options: RunProcessOptions,
): Promise<RunProcessResult> {
  const maxBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
  return new Promise((resolve) => {
    if (options.signal?.aborted) {
      resolve({ stdout: "", stderr: "", exitCode: null, signal: null, killedBy: "abort", spawnError: null });
      return;
    }
    const child = spawn(command, [...args], {
      shell: false,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: options.env,
      cwd: options.cwd,
    });
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let killedBy: "timeout" | "abort" | null = null;
    let spawnError: NodeJS.ErrnoException | null = null;
    let settled = false;
    let forceTimer: NodeJS.Timeout | undefined;

    const terminate = (why: "timeout" | "abort") => {
      if (killedBy) return;
      killedBy = why;
      killGroup(child.pid, "SIGTERM");
      forceTimer = setTimeout(() => killGroup(child.pid, "SIGKILL"), KILL_GRACE_MS);
    };
    const timer = setTimeout(() => terminate("timeout"), options.timeoutMs);
    const onAbort = () => terminate("abort");
    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= maxBytes) return;
      stdoutBytes += chunk.length;
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes >= maxBytes) return;
      stderrBytes += chunk.length;
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      spawnError = error;
    });
    child.on("close", (exitCode, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      options.signal?.removeEventListener("abort", onAbort);
      // Make sure no grandchild outlives the direct child.
      killGroup(child.pid, "SIGKILL");
      resolve({ stdout, stderr, exitCode, signal, killedBy, spawnError });
    });
  });
}

/**
 * Variable names that look like secrets: a `TOKEN`, `SECRET`, `KEY`, `PASSWORD`, `PASSWD`, `CREDENTIAL(S)`
 * or `AUTH` segment (separated by `_`). Matches `HF_TOKEN`, `HF_TOKEN_PATH`, `HUGGING_FACE_HUB_TOKEN`, `XDG_*_KEY`,
 * but not `HF_HOME`, `HF_HUB_OFFLINE` or `WHISPER_MODEL`.
 */
const SECRET_NAME = /(^|_)(TOKEN|SECRET|KEY|PASSWORD|PASSWD|CREDENTIALS?|AUTH)(_|$)/i;

/** Copy of the environment without the secret-looking variables (`SECRET_NAME`). */
export function withoutSecrets(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && !SECRET_NAME.test(key)) env[key] = value;
  }
  return env;
}

/** Minimal environment for the transcriber: PATH, HOME, locale and model-cache variables. Secrets never pass. */
export function minimalEnv(source: NodeJS.ProcessEnv = processEnv()): NodeJS.ProcessEnv {
  const allowed = new Set(["PATH", "HOME", "USER", "LANG", "LC_ALL", "TMPDIR", "TZ"]);
  const prefixes = ["HF_", "WHISPER_", "TRANSFORMERS_", "TORCH_", "XDG_"];
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    // The cache prefixes would let `HF_TOKEN` and friends through: secrets never reach the child.
    if (SECRET_NAME.test(key)) continue;
    if (allowed.has(key) || prefixes.some((p) => key.startsWith(p))) env[key] = value;
  }
  return env;
}
