/**
 * Speech fallback: macOS `say` with a pt-BR voice (default Luciana). Zero install, measured RTF 0.018, a clearly
 * synthetic but Brazilian voice. One call per part:
 * `/usr/bin/say -v <voice> [-r <rate>] -f <part-N.txt> -o <part-N.aiff>`. The text goes through a 0600 file inside the
 * request folder, never as an argument; the text's own embedded `say` commands (`[[...]]`) are stripped and only this
 * code writes the pauses (`[[slnc N]]`) between chunks.
 */

import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, stat, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { minimalEnv, runProcess } from "../audio/run-process.js";
import { t } from "../i18n/index.js";
import type { TextChunk } from "./chunker.js";
import { TtsError } from "./errors.js";
import {
  partFileName,
  partTimeoutMs,
  type SynthesisRequest,
  type SynthesizedPart,
  type Synthesizer,
} from "./synthesizer.js";

export interface SaySynthesizerOptions {
  /** Defaults to `/usr/bin/say`. */
  command?: string;
  /** `say` voice (default Luciana). */
  voice?: string;
  /** Words per minute; `null` = the voice's own rate (scaled by `speed` when the request carries a speed). */
  rate?: number | null;
  /** Upper bound of each part's deadline. Default 300 s. */
  timeoutMs?: number;
  /** Child environment; default: `minimalEnv()`. */
  env?: NodeJS.ProcessEnv;
}

export const DEFAULT_SAY_COMMAND = "/usr/bin/say";
export const DEFAULT_SAY_VOICE = "Luciana";
/** Base rate when the config sets none and the request changes the speed (`say` speaks ~175 to 200 words/min). */
export const DEFAULT_SAY_RATE = 180;
const DEFAULT_TIMEOUT_MS = 300_000;
const SAY_VOICE = /^[A-Za-z][A-Za-z0-9 ()._-]{0,60}$/;

/** Text of the `say` file: chunks with this code's pauses; double brackets in the original text are dropped. */
export function sayScript(chunks: readonly TextChunk[]): string {
  return chunks
    .map((chunk, i) => {
      const text = chunk.text.replace(/\[\[|\]\]/g, " ").trim();
      const last = i === chunks.length - 1;
      return last || chunk.pauseAfterMs <= 0 ? text : `${text} [[slnc ${Math.round(chunk.pauseAfterMs)}]]`;
    })
    .join("\n");
}

export class SaySynthesizer implements Synthesizer {
  readonly name: string;
  private readonly command: string;
  private readonly voice: string;
  private readonly rate: number | null;
  private readonly timeoutMs: number;
  private readonly env: NodeJS.ProcessEnv;

  constructor(options: SaySynthesizerOptions = {}) {
    this.command = options.command ?? DEFAULT_SAY_COMMAND;
    this.voice = options.voice ?? DEFAULT_SAY_VOICE;
    if (!SAY_VOICE.test(this.voice)) throw new RangeError("invalid say voice");
    const rate = options.rate ?? null;
    if (rate !== null && (!Number.isFinite(rate) || rate < 80 || rate > 400))
      throw new RangeError("say rate must be between 80 and 400 words per minute");
    this.rate = rate;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.env = options.env ?? minimalEnv();
    this.name = `say:${this.voice}`;
  }

  /** Effective rate: the configured one, adjusted by the request speed; `null` = the voice default. */
  effectiveRate(speed: number | undefined): number | null {
    if (speed === undefined || speed === 1) return this.rate;
    return Math.round((this.rate ?? DEFAULT_SAY_RATE) * speed);
  }

  /** Fixed arguments; only the absolute paths (generated here) and the numeric rate vary. */
  buildArgs(textPath: string, outPath: string, speed?: number): string[] {
    const args = ["-v", this.voice];
    const rate = this.effectiveRate(speed);
    if (rate !== null) args.push("-r", String(rate));
    args.push("-f", resolve(textPath), "-o", resolve(outPath));
    return args;
  }

  async *synthesize(request: SynthesisRequest, signal: AbortSignal): AsyncGenerator<SynthesizedPart> {
    const workDir = resolve(request.workDir);
    for (const part of request.parts) {
      if (signal.aborted) throw new TtsError("aborted", t("voice.saySynthesizer.speechSynthesisCancelled"));
      const textPath = join(workDir, `part-${part.index}.txt`);
      const outPath = join(workDir, partFileName(part.index, "aiff"));
      await writeFile(textPath, sayScript(part.chunks), { mode: 0o600, flag: "wx" });
      let result: Awaited<ReturnType<typeof runProcess>>;
      try {
        result = await runProcess(this.command, this.buildArgs(textPath, outPath, request.speed), {
          timeoutMs: partTimeoutMs(part, this.timeoutMs),
          signal,
          env: this.env,
          cwd: workDir,
          maxOutputBytes: 64 * 1024,
        });
      } finally {
        await unlink(textPath).catch(() => {});
      }
      if (result.spawnError) {
        const missing = result.spawnError.code === "ENOENT" || result.spawnError.code === "EACCES";
        throw new TtsError(
          missing ? "unavailable" : "synthesis_failed",
          missing ? t("voice.saySynthesizer.notAvailable") : t("voice.saySynthesizer.couldNotStart"),
        );
      }
      if (result.killedBy === "timeout") throw new TtsError("timeout", t("voice.saySynthesizer.timedOut"));
      if (result.killedBy === "abort")
        throw new TtsError("aborted", t("voice.saySynthesizer.speechSynthesisCancelled"));
      if (result.exitCode !== 0)
        throw new TtsError("synthesis_failed", t("voice.saySynthesizer.exitedWithError"), {
          exitCode: result.exitCode,
        });
      const info = await stat(outPath).catch(() => null);
      if (!info?.isFile() || info.size === 0)
        throw new TtsError("synthesis_failed", t("voice.saySynthesizer.producedNoAudio"));
      yield { index: part.index, path: outPath, engine: this.name };
    }
  }

  /** For the doctor: `say` is executable and the voice is installed (`say -v '?'`). */
  async available(): Promise<{ ok: boolean; detail: string }> {
    try {
      await access(this.command, constants.X_OK);
    } catch {
      return { ok: false, detail: t("voice.saySynthesizer.notFound", { command: this.command }) };
    }
    const voices = await new Promise<string | null>((done) => {
      execFile(this.command, ["-v", "?"], { timeout: 10_000, env: this.env }, (error, stdout) =>
        done(error ? null : stdout),
      );
    });
    if (voices === null) return { ok: false, detail: t("voice.saySynthesizer.couldNotListVoices") };
    const installed = voices.split("\n").some((line) => line.trim().split(/\s{2,}/)[0] === this.voice);
    if (!installed)
      return { ok: false, detail: t("voice.saySynthesizer.voiceNotInstalled", { voice: this.voice }) };
    return { ok: true, detail: t("voice.saySynthesizer.voiceInstalled", { voice: this.voice }) };
  }
}
