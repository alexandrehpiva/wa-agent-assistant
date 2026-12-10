/**
 * whisper.cpp transcriber: local `whisper-cli` (Homebrew `whisper-cpp`, Metal on Apple Silicon) with a GGML
 * model, `large-v3-turbo-q8_0` by default. One process per audio: the model's cold start measured on an
 * Apple Silicon Mac is about 1 s (the `small` model of `transcribe-cli` took ~20 s), so there is no warm server.
 *
 * `whisper-cli -m <model> -f <wav> -l <language> -np -oj -of <dir>/whisper`: the result is written as JSON next
 * to the WAV (the pipeline's 0700 temporary directory); stdout is only the fallback if the JSON is missing.
 * stderr (Metal logs, paths) never goes into a message. Serial queue: one process at a time.
 *
 * NEVER `-nt`. In whisper.cpp it does not only hide the timestamps: it turns off time tokens during decoding,
 * and the 30 s window is then cut off forcibly, losing the last words of the window (and whole stretches of
 * long audio). Measured on real recordings: a 30.6 s clip lost its final sentence; 243 s and 322 s clips lost
 * 17% and 31% of the words. Without `-nt` the text comes out complete (stdout gains timestamps, which
 * `parseWhisperCppStdout` strips).
 *
 * With `prompt`, the vocabulary hint goes in `--prompt` (Whisper's initial prompt, up to n_text_ctx/2 = 224
 * tokens). `--carry-initial-prompt` is not used (measured no spelling gain on long audio).
 *
 * Safety net: if the end of the last segment falls more than `COVERAGE_GAP_MS` before the end of the audio, or
 * the text ends in a cut-off ellipsis, it re-runs WITHOUT the prompt and keeps the version that covers more of
 * the audio.
 */
import { constants } from "node:fs";
import { access, readFile, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Transcriber } from "../core/agent-ports.js";
import { t } from "../i18n/index.js";
import { AudioError } from "./errors.js";
import { minimalEnv, runProcess } from "./run-process.js";
import { SerialQueue } from "./serial-queue.js";
import { wavDurationMs } from "./wav.js";

export interface WhisperCppOptions {
  /** Absolute path to `whisper-cli`. */
  command: string;
  /** Absolute path to the GGML model (`ggml-<name>.bin`). */
  modelPath: string;
  timeoutMs?: number;
  /** Child environment; defaults to `minimalEnv()`. */
  env?: NodeJS.ProcessEnv;
}

/** Default for `assistant.audio.transcriber.whisperCpp.timeoutSec`. */
export const DEFAULT_WHISPER_CPP_TIMEOUT_MS = 300_000;
const OUTPUT_BASE = "whisper";
/** A last segment ending more than this before the end of the audio indicates truncated text. */
export const COVERAGE_GAP_MS = 1500;
/** The second attempt (without prompt) only wins if it covers at least this much more than the first. */
export const COVERAGE_GAIN_MS = 1000;
/** Text ending in an ellipsis is Whisper's truncation signal (`E...`). */
const TRAILING_ELLIPSIS = /(?:\.{3}|…)\s*$/u;
// Stdout line with timestamps: `[00:00:00.000 --> 00:00:05.000]  text`.
const STDOUT_TIMESTAMP = /^\s*\[\d{2}:\d{2}:\d{2}\.\d{3}\s*-->\s*\d{2}:\d{2}:\d{2}\.\d{3}\]\s*/;
const LANGUAGE_CODE = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})?$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI sequences from the child output
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;

/** The prompt goes as ONE argument (no shell); no control characters or line breaks, and it cannot start with `-`. */
export function sanitizePrompt(prompt: string): string {
  let flat = "";
  for (const char of prompt) {
    const code = char.codePointAt(0) ?? 0;
    flat += code < 0x20 || code === 0x7f ? " " : char;
  }
  return flat
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^-+\s*/, "")
    .slice(0, 1000);
}

/** whisper.cpp only knows the base code (`pt`, not `pt-BR`). */
export function whisperLanguage(language: string): string {
  if (language === "auto") return "auto";
  return (language.split(/[-_]/)[0] ?? language).toLowerCase();
}

/** Short model name from the file (`ggml-large-v3-turbo-q8_0.bin` becomes `large-v3-turbo-q8_0`). */
export function modelLabel(modelPath: string): string {
  return basename(modelPath)
    .replace(/^ggml-/, "")
    .replace(/\.bin$/, "");
}

export interface ParsedWhisperJson {
  text: string;
  language: string | null;
  /** End (ms) of the last timed segment, or `null` when the JSON has no timestamps. */
  endMs: number | null;
}

/** Reads the `-oj` JSON: joins the segments and takes the language (detected or requested). `null` if the format is wrong. */
export function parseWhisperCppJson(raw: string): ParsedWhisperJson | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || typeof data !== "object") return null;
  const obj = data as { result?: { language?: unknown }; transcription?: unknown };
  if (!Array.isArray(obj.transcription)) return null;
  const text = obj.transcription
    .map((seg) => (seg && typeof seg === "object" ? String((seg as { text?: unknown }).text ?? "") : ""))
    .map((piece) => piece.trim())
    .filter((piece) => piece.length > 0)
    .join(" ")
    .trim();
  const lang = obj.result?.language;
  const language = typeof lang === "string" && LANGUAGE_CODE.test(lang) ? lang : null;
  let endMs: number | null = null;
  for (const seg of obj.transcription) {
    const to = (seg as { offsets?: { to?: unknown } } | null)?.offsets?.to;
    if (typeof to === "number" && Number.isFinite(to) && (endMs === null || to > endMs)) endMs = to;
  }
  return { text, language, endMs };
}

/** Stdout text: result lines without ANSI codes or timestamps. Fallback for when the JSON does not exist. */
export function parseWhisperCppStdout(stdout: string): string {
  return stdout
    .replace(ANSI, "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(STDOUT_TIMESTAMP, "").trim())
    .filter((line) => line.length > 0)
    .join(" ")
    .trim();
}

export class WhisperCppTranscriber implements Transcriber {
  readonly name: string;
  private readonly queue = new SerialQueue();
  private readonly timeoutMs: number;
  private readonly env: NodeJS.ProcessEnv;

  constructor(private readonly options: WhisperCppOptions) {
    this.name = `whisper-cpp:${modelLabel(options.modelPath)}`;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_WHISPER_CPP_TIMEOUT_MS;
    this.env = options.env ?? minimalEnv();
  }

  get model(): string {
    return modelLabel(this.options.modelPath);
  }

  buildArgs(wavPath: string, language: string, prompt?: string): string[] {
    const outBase = join(dirname(wavPath), OUTPUT_BASE);
    const initialPrompt = prompt === undefined ? "" : sanitizePrompt(prompt);
    return [
      "-m",
      this.options.modelPath,
      "-f",
      wavPath,
      "-l",
      whisperLanguage(language),
      "-np",
      "-oj",
      "-of",
      outBase,
      ...(initialPrompt === "" ? [] : ["--prompt", initialPrompt]),
    ];
  }

  transcribe(
    wavPath: string,
    opts: { language: string | "auto"; signal: AbortSignal; prompt?: string },
  ): Promise<{ text: string; language: string | null; durationMs: number }> {
    if (opts.language !== "auto" && !LANGUAGE_CODE.test(opts.language)) {
      return Promise.reject(
        new AudioError("transcription_failed", t("voice.whisperCppTranscriber.invalidLanguageCode")),
      );
    }
    return this.queue
      .run(() => this.runOnce(wavPath, opts), opts.signal)
      .catch((error) => {
        if (error instanceof AudioError) throw error;
        if (opts.signal.aborted)
          throw new AudioError("aborted", t("voice.whisperCppTranscriber.transcriptionCancelled"));
        throw error;
      });
  }

  private async runOnce(
    wavPath: string,
    opts: { language: string; signal: AbortSignal; prompt?: string },
  ): Promise<{ text: string; language: string | null; durationMs: number }> {
    if (!(await isFile(this.options.modelPath)))
      throw new AudioError("unavailable", t("voice.whisperCppTranscriber.modelNotInstalled"));
    const durationMs = (await wavDurationMs(wavPath)) ?? 0;
    let parsed = await this.runWhisper(wavPath, opts.language, opts.prompt, opts.signal);
    if (
      opts.prompt !== undefined &&
      sanitizePrompt(opts.prompt) !== "" &&
      looksTruncated(parsed, durationMs)
    ) {
      // Text was cut off with the prompt: re-run without it and keep the version that covers more of the audio.
      const retry = await this.runWhisper(wavPath, opts.language, undefined, opts.signal).catch((error) => {
        if (error instanceof AudioError && error.reason === "aborted") throw error;
        return null;
      });
      if (retry !== null && retry.text.length > 0 && coversMore(retry, parsed)) parsed = retry;
    }
    const requested = opts.language === "auto" ? null : whisperLanguage(opts.language);
    return { text: parsed.text, language: parsed.language ?? requested, durationMs };
  }

  private async runWhisper(
    wavPath: string,
    language: string,
    prompt: string | undefined,
    signal: AbortSignal,
  ): Promise<ParsedWhisperJson> {
    const jsonPath = join(dirname(wavPath), `${OUTPUT_BASE}.json`);
    // A JSON left over from an earlier run is never valid for this one.
    await rm(jsonPath, { force: true });
    const result = await runProcess(this.options.command, this.buildArgs(wavPath, language, prompt), {
      timeoutMs: this.timeoutMs,
      signal,
      env: this.env,
    });
    if (result.spawnError) {
      const missing = result.spawnError.code === "ENOENT" || result.spawnError.code === "EACCES";
      throw new AudioError(
        missing ? "unavailable" : "transcription_failed",
        missing
          ? t("voice.whisperCppTranscriber.notInstalled")
          : t("voice.whisperCppTranscriber.couldNotStart"),
      );
    }
    if (result.killedBy === "timeout")
      throw new AudioError("timeout", t("voice.whisperCppTranscriber.timedOut"), {
        timeoutMs: this.timeoutMs,
      });
    if (result.killedBy === "abort")
      throw new AudioError("aborted", t("voice.whisperCppTranscriber.transcriptionCancelled"));
    if (result.exitCode !== 0)
      throw new AudioError("transcription_failed", t("voice.whisperCppTranscriber.exitedWithError"), {
        exitCode: result.exitCode,
      });
    const json = await readFile(jsonPath, "utf8").catch(() => null);
    const parsed = (json === null ? null : parseWhisperCppJson(json)) ?? {
      text: parseWhisperCppStdout(result.stdout),
      language: null,
      endMs: null,
    };
    if (parsed.text.length === 0)
      throw new AudioError("empty_transcript", t("voice.whisperCppTranscriber.noSpeech"));
    return parsed;
  }

  /** For the doctor: executable binary and model file present (without loading the model). */
  async available(): Promise<{ ok: boolean; detail: string }> {
    const model = this.model;
    try {
      await access(this.options.command, constants.X_OK);
    } catch {
      return {
        ok: false,
        detail: t("voice.whisperCppTranscriber.notFoundOrNotExecutable", { command: this.options.command }),
      };
    }
    const info = await stat(this.options.modelPath).catch(() => null);
    if (!info?.isFile())
      return {
        ok: false,
        detail: t("voice.whisperCppTranscriber.modelMissing", { model, modelPath: this.options.modelPath }),
      };
    const mb = Math.round(info.size / 1_000_000);
    return {
      ok: true,
      detail: t("voice.whisperCppTranscriber.installed", { model, command: this.options.command, mb }),
    };
  }
}

/** Coverage by time (end of the last segment vs. WAV duration) or a cut-off ellipsis at the end. */
export function looksTruncated(parsed: ParsedWhisperJson, durationMs: number): boolean {
  if (TRAILING_ELLIPSIS.test(parsed.text)) return true;
  return parsed.endMs !== null && durationMs > 0 && durationMs - parsed.endMs > COVERAGE_GAP_MS;
}

/** The new attempt only wins if the segment end reaches clearly further; without timestamps, the longer text wins. */
function coversMore(candidate: ParsedWhisperJson, current: ParsedWhisperJson): boolean {
  if (candidate.endMs !== null && current.endMs !== null)
    return candidate.endMs - current.endMs > COVERAGE_GAIN_MS;
  return candidate.text.length > current.text.length;
}

async function isFile(path: string): Promise<boolean> {
  const info = await stat(path).catch(() => null);
  return Boolean(info?.isFile());
}
