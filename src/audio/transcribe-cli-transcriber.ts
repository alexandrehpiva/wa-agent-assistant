/**
 * Transcriber that calls the local `transcribe-cli`:
 * `<command> transcribe <wav> --model whisper --whisper-size <m> --language <l>`.
 * The first stdout line (`modelo=... idioma=... tempo=...`, the external tool's own Portuguese metadata format)
 * is metadata and is stripped; stderr (Python warnings) is ignored. Serial queue: one process at a time.
 * A timeout kills the process group.
 */
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import type { Transcriber } from "../core/agent-ports.js";
import { t } from "../i18n/index.js";
import { AudioError } from "./errors.js";
import { minimalEnv, runProcess } from "./run-process.js";
import { SerialQueue } from "./serial-queue.js";

export interface TranscribeCliOptions {
  /** Absolute path of the `transcribe-cli` binary. */
  command: string;
  /** Whisper size: `tiny|base|small|medium|large|turbo`. */
  model?: string;
  timeoutMs?: number;
  /** Environment of the child; default: `minimalEnv()`. */
  env?: NodeJS.ProcessEnv;
}

const METADATA_LINE = /^modelo=/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI sequences from the child's output
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;
const LANGUAGE_CODE = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})?$/;

export interface ParsedTranscript {
  text: string;
  language: string | null;
  durationMs: number | null;
}

/** Splits the `modelo=` line from the text; extracts language and time when present. */
export function parseTranscribeCliOutput(stdout: string): ParsedTranscript {
  const lines = stdout.replace(ANSI, "").replace(/\r\n?/g, "\n").split("\n");
  let language: string | null = null;
  let durationMs: number | null = null;
  const body: string[] = [];
  for (const line of lines) {
    if (METADATA_LINE.test(line.trim())) {
      const lang = /idioma=(\S+)/.exec(line)?.[1];
      if (lang && LANGUAGE_CODE.test(lang)) language = lang;
      const tempo = /tempo=([0-9]+(?:\.[0-9]+)?)s/.exec(line)?.[1];
      if (tempo) durationMs = Math.round(Number(tempo) * 1000);
      continue;
    }
    body.push(line);
  }
  return { text: body.join("\n").trim(), language, durationMs };
}

export class TranscribeCliTranscriber implements Transcriber {
  readonly name = "transcribe-cli";
  private readonly queue = new SerialQueue();
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly env: NodeJS.ProcessEnv;

  constructor(private readonly options: TranscribeCliOptions) {
    this.model = options.model ?? "small";
    // Same default as the config schema (`DEFAULT_TRANSCRIBE_TIMEOUT_SEC`); the daemon always passes the configured value.
    this.timeoutMs = options.timeoutMs ?? 900_000;
    this.env = options.env ?? minimalEnv();
  }

  buildArgs(wavPath: string, language: string): string[] {
    const args = ["transcribe", wavPath, "--model", "whisper", "--whisper-size", this.model];
    if (language !== "auto") args.push("--language", language);
    return args;
  }

  transcribe(
    wavPath: string,
    opts: { language: string | "auto"; signal: AbortSignal },
  ): Promise<{ text: string; language: string | null; durationMs: number }> {
    if (opts.language !== "auto" && !LANGUAGE_CODE.test(opts.language)) {
      return Promise.reject(
        new AudioError("transcription_failed", t("voice.transcribeCliTranscriber.invalidLanguageCode")),
      );
    }
    return this.queue
      .run(() => this.runOnce(wavPath, opts), opts.signal)
      .catch((error) => {
        if (error instanceof AudioError) throw error;
        if (opts.signal.aborted)
          throw new AudioError("aborted", t("voice.transcribeCliTranscriber.transcriptionCancelled"));
        throw error;
      });
  }

  private async runOnce(
    wavPath: string,
    opts: { language: string; signal: AbortSignal },
  ): Promise<{ text: string; language: string | null; durationMs: number }> {
    const startedAt = Date.now();
    const result = await runProcess(this.options.command, this.buildArgs(wavPath, opts.language), {
      timeoutMs: this.timeoutMs,
      signal: opts.signal,
      env: this.env,
    });
    if (result.spawnError) {
      const missing = result.spawnError.code === "ENOENT" || result.spawnError.code === "EACCES";
      throw new AudioError(
        missing ? "unavailable" : "transcription_failed",
        missing
          ? t("voice.transcribeCliTranscriber.notInstalled")
          : t("voice.transcribeCliTranscriber.couldNotStart"),
      );
    }
    if (result.killedBy === "timeout")
      throw new AudioError("timeout", t("voice.transcribeCliTranscriber.timedOut"), {
        timeoutMs: this.timeoutMs,
      });
    if (result.killedBy === "abort")
      throw new AudioError("aborted", t("voice.transcribeCliTranscriber.transcriptionCancelled"));
    if (result.exitCode !== 0)
      throw new AudioError("transcription_failed", t("voice.transcribeCliTranscriber.exitedWithError"), {
        exitCode: result.exitCode,
      });
    const parsed = parseTranscribeCliOutput(result.stdout);
    if (parsed.text.length === 0)
      throw new AudioError("empty_transcript", t("voice.transcribeCliTranscriber.noSpeech"));
    return {
      text: parsed.text,
      language: parsed.language,
      durationMs: parsed.durationMs ?? Date.now() - startedAt,
    };
  }

  /**
   * For the doctor: does the binary exist and is it executable? Deliberately cheap: `list-models` imports
   * PyTorch and took 14 s to 79 s cold. The model check is `verifyModels()`.
   */
  async available(): Promise<{ ok: boolean; detail: string }> {
    try {
      await access(this.options.command, constants.X_OK);
      return { ok: true, detail: t("voice.transcribeCliTranscriber.found", { model: this.model }) };
    } catch {
      return {
        ok: false,
        detail: t("voice.transcribeCliTranscriber.notFoundOrNotExecutable", {
          command: this.options.command,
        }),
      };
    }
  }

  /** Slow check (selftest): does `list-models` report Whisper as ready (`pronto`, the tool's own wording)? */
  async verifyModels(timeoutMs = 120_000): Promise<{ ok: boolean; detail: string }> {
    const result = await runProcess(this.options.command, ["list-models"], { timeoutMs, env: this.env });
    if (result.spawnError)
      return {
        ok: false,
        detail: t("voice.transcribeCliTranscriber.notFound", { command: this.options.command }),
      };
    if (result.killedBy === "timeout")
      return { ok: false, detail: t("voice.transcribeCliTranscriber.listModelsTimedOut") };
    if (result.exitCode !== 0)
      return { ok: false, detail: t("voice.transcribeCliTranscriber.listModelsFailed") };
    const whisperLine = result.stdout.split("\n").find((l) => /^whisper:/i.test(l.trim()));
    if (whisperLine && /pronto/i.test(whisperLine))
      return { ok: true, detail: t("voice.transcribeCliTranscriber.whisperReady") };
    return { ok: false, detail: t("voice.transcribeCliTranscriber.whisperNotReady") };
  }
}
