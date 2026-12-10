/**
 * JSON Lines protocol of the Python speech workers (shared by the Piper and mlx-audio workers): the daemon writes
 * one line to stdin and reads one line per finished part (`{"part":n,"ok":true,"seconds":..}`), in order, and
 * finally `{"done":true}`. The shared reading lives here: part order, each part's file present, a per-part
 * proportional timeout, a deadline to exit after `done`, and translation of how the process ended into `TtsError`.
 */

import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { t } from "../i18n/index.js";
import { TtsError } from "./errors.js";
import { type LineProcessExit, spawnLineProcess } from "./line-process.js";
import { partFileName, partTimeoutMs, type SynthesisRequest, type SynthesizedPart } from "./synthesizer.js";

/** Worker exit code when the engine or the model is missing. */
export const WORKER_EXIT_UNAVAILABLE = 3;
/** Worker exit code when the request is invalid (path outside the folder, bad JSON). */
export const WORKER_EXIT_INVALID = 2;

/** Deadline for the worker to exit after `{"done":true}`. */
const DONE_GRACE_MS = 15_000;

interface WorkerPartLine {
  part: number;
  ok: boolean;
  seconds?: number;
  reason?: string;
}

export function parseWorkerLine(line: string): WorkerPartLine | { done: true } | null {
  let data: unknown;
  try {
    data = JSON.parse(line);
  } catch {
    return null;
  }
  if (!data || typeof data !== "object") return null;
  const obj = data as Record<string, unknown>;
  if (obj.done === true) return { done: true };
  if (typeof obj.part !== "number" || !Number.isInteger(obj.part) || typeof obj.ok !== "boolean") return null;
  return {
    part: obj.part,
    ok: obj.ok,
    seconds: typeof obj.seconds === "number" && Number.isFinite(obj.seconds) ? obj.seconds : undefined,
    reason: typeof obj.reason === "string" ? obj.reason : undefined,
  };
}

export interface WorkerRun {
  /** Engine name recorded in each part (`piper:pt_BR-faber-medium`). */
  engine: string;
  python: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  /** A linha do stdin (com `\n`). */
  stdin: string;
  /** Upper bound of each part's deadline. */
  timeoutMs: number;
  /** "Not installed" texts (the process does not start; the worker exits with 3). */
  missingEnvironment: string;
  missingEngine: string;
}

/** Roda o worker e entrega as partes (`part-<n>.wav` em `workDir`) assim que ficam prontas. */
export async function* runSpeechWorker(
  run: WorkerRun,
  request: SynthesisRequest,
  signal: AbortSignal,
): AsyncGenerator<SynthesizedPart> {
  if (signal.aborted) throw new TtsError("aborted", t("voice.workerProtocol.speechSynthesisCancelled"));
  if (request.parts.length === 0) return;
  const first = request.parts[0];
  const proc = spawnLineProcess(run.python, run.args, {
    env: run.env,
    cwd: request.workDir,
    stdin: run.stdin,
    signal,
    timeoutMs: first ? partTimeoutMs(first, run.timeoutMs) : run.timeoutMs,
  });
  const lines = proc.lines();
  let next = 0;
  let done = false;
  try {
    for await (const line of lines) {
      const parsed = done ? null : parseWorkerLine(line);
      if (parsed === null) {
        proc.terminate("overflow");
        throw new TtsError("synthesis_failed", t("voice.workerProtocol.unexpectedAnswer"));
      }
      if ("done" in parsed) {
        // Reads to the end of stdout: the worker exits right after; any extra line is a protocol error.
        done = true;
        proc.arm(DONE_GRACE_MS);
        continue;
      }
      const expected = request.parts[next];
      if (!expected || parsed.part !== expected.index) {
        proc.terminate("overflow");
        throw new TtsError("synthesis_failed", t("voice.workerProtocol.partsOutOfOrder"));
      }
      if (!parsed.ok) {
        proc.terminate("closed");
        throw new TtsError("synthesis_failed", t("voice.workerProtocol.couldNotSynthesizePart"), {
          part: parsed.part,
          workerReason: parsed.reason ?? null,
        });
      }
      const path = join(resolve(request.workDir), partFileName(expected.index, "wav"));
      const info = await stat(path).catch(() => null);
      if (!info?.isFile() || info.size === 0) {
        proc.terminate("closed");
        throw new TtsError("synthesis_failed", t("voice.workerProtocol.producedNoAudio"), {
          part: parsed.part,
        });
      }
      next += 1;
      const following = request.parts[next];
      if (following) proc.arm(partTimeoutMs(following, run.timeoutMs));
      yield { index: expected.index, path, seconds: parsed.seconds, engine: run.engine };
    }
  } finally {
    // Closes the reader (ends the child if it is still alive, for example when the consumer gave up).
    await lines.return(undefined);
  }
  const exit = await proc.exit;
  if (done && next === request.parts.length && exit.exitCode === 0 && !exit.killedBy) return;
  throw workerFailure(run, exit, done, next, request.parts.length);
}

function workerFailure(
  run: WorkerRun,
  exit: LineProcessExit,
  done: boolean,
  delivered: number,
  total: number,
): TtsError {
  if (exit.spawnError) {
    const missing = exit.spawnError.code === "ENOENT" || exit.spawnError.code === "EACCES";
    return new TtsError(
      missing ? "unavailable" : "synthesis_failed",
      missing ? run.missingEnvironment : t("voice.workerProtocol.couldNotStart"),
    );
  }
  if (exit.killedBy === "timeout")
    return new TtsError("timeout", t("voice.workerProtocol.timedOut"), { delivered });
  if (exit.killedBy === "abort")
    return new TtsError("aborted", t("voice.workerProtocol.speechSynthesisCancelled"));
  if (exit.killedBy === "overflow")
    return new TtsError("synthesis_failed", t("voice.workerProtocol.wroteTooMuchOutput"));
  if (exit.exitCode === WORKER_EXIT_UNAVAILABLE) return new TtsError("unavailable", run.missingEngine);
  return new TtsError("synthesis_failed", t("voice.workerProtocol.stoppedBeforeFinishing"), {
    exitCode: exit.exitCode,
    delivered,
    total,
    done,
  });
}
