/**
 * AudioPipeline: downloads (with a cap), converts and transcribes. It only talks to the `AudioConverter` and
 * `Transcriber` ports. Size and duration caps are checked BEFORE the download; the real size is
 * checked again afterwards (the message header is declared by the sender). Temporary directory
 * is 0700 and always removed in `finally`.
 */
import { chmod, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import type { AudioConverter, Transcriber } from "../core/agent-ports.js";
import type { DownloadMediaResult, MessageTarget } from "../core/api.js";
import { type Message, WaError } from "../core/types.js";
import { t } from "../i18n/index.js";
import { AudioError } from "./errors.js";
import { wavDurationMs } from "./wav.js";

export interface AudioPipelineOptions {
  converter: AudioConverter;
  transcriber: Transcriber;
  /** `WaApi.downloadMedia` (with the driver's own cap). Required only for `transcribeMessage`. */
  download?: (target: MessageTarget) => Promise<DownloadMediaResult>;
  /** Default 600 s (`assistant.audio.maxSeconds`). */
  maxSeconds?: number;
  /** Default 26214400 (`assistant.audio.maxBytes`). */
  maxBytes?: number;
  /** Default `"pt"`; `"auto"` lets Whisper detect the language. */
  language?: string;
  downloadTimeoutMs?: number;
  /** Where to create temporary directories (default `os.tmpdir()`). */
  tmpRoot?: string;
  /**
   * Speed-up applied by the converter (`assistant.audio.tempo`). Only used to report the duration of the
   * original audio: the sped-up WAV is `tempo` times shorter. Default 1.
   */
  tempo?: number;
  /**
   * Initial Whisper prompt (the account owner's vocabulary), requested at the time of each audio. Never throws or
   * delays: an error or `null` means no prompt.
   */
  initialPrompt?: () => string | null | undefined;
}

export interface TranscriptResult {
  text: string;
  language: string | null;
  durationMs: number;
  transcriber: string;
  /** Time of each step, in ms (to diagnose slowness; never text). */
  timings?: { downloadMs: number; convertMs: number; transcribeMs: number };
  /** Size of the initial prompt sent to Whisper (0 = no prompt). Never the text. */
  promptChars?: number;
}

export const DEFAULT_MAX_SECONDS = 600;
export const DEFAULT_MAX_BYTES = 26_214_400;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 60_000;

/**
 * Code (`WaError.code`) and HTTP status (`details.statusCode`) of the download error, when present. The
 * `downloadError` goes in the `AudioError` `details` for callers that must decide whether the media can still be downloaded.
 */
function downloadErrorFacts(error: unknown): { downloadError: { code?: string; statusCode?: number } } {
  const facts: { code?: string; statusCode?: number } = {};
  if (error instanceof WaError) {
    facts.code = error.code;
    const status = error.details?.statusCode;
    if (typeof status === "number") facts.statusCode = status;
  }
  return { downloadError: facts };
}

/** Throws `AudioError("aborted")` if the signal has already fired. */
function ensureNotAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new AudioError("aborted", t("voice.audioPipeline.transcriptionCancelled"));
}

/** True if `candidate` is `root` or lies inside it (both already resolved with `realpath`). */
export function isInside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root.endsWith(sep) ? root : root + sep);
}

export class AudioPipeline {
  readonly maxSeconds: number;
  readonly maxBytes: number;
  private readonly language: string;
  private readonly downloadTimeoutMs: number;

  constructor(private readonly options: AudioPipelineOptions) {
    this.maxSeconds = options.maxSeconds ?? DEFAULT_MAX_SECONDS;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.language = options.language ?? "pt";
    this.downloadTimeoutMs = options.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
  }

  /** Checks the declared kind, size and duration without downloading anything. Throws `AudioError` over the cap. */
  checkCaps(message: Pick<Message, "kind" | "media">): void {
    if (message.kind !== "voice" && message.kind !== "audio")
      throw new AudioError("unsupported_kind", t("voice.audioPipeline.onlyVoiceOrAudio"));
    const media = message.media;
    if (media?.sizeBytes != null && media.sizeBytes > this.maxBytes)
      throw new AudioError("too_large", t("voice.audioPipeline.tooLarge", { maxBytes: this.maxBytes }), {
        sizeBytes: media.sizeBytes,
        maxBytes: this.maxBytes,
      });
    if (media?.durationSeconds != null && media.durationSeconds > this.maxSeconds)
      throw new AudioError("too_long", t("voice.audioPipeline.tooLong", { maxSeconds: this.maxSeconds }), {
        durationSeconds: media.durationSeconds,
        maxSeconds: this.maxSeconds,
      });
  }

  /** Voice/audio message: caps, download with a timeout, then `transcribeFile`. */
  async transcribeMessage(
    message: Pick<Message, "id" | "chatJid" | "kind" | "media">,
    signal: AbortSignal,
  ): Promise<TranscriptResult> {
    this.checkCaps(message);
    const download = this.options.download;
    if (!download) throw new AudioError("unavailable", t("voice.audioPipeline.downloadNotConfigured"));
    ensureNotAborted(signal);
    const downloadStart = Date.now();
    const downloaded = await this.withTimeout(
      download({ chat: message.chatJid, messageId: message.id }),
      signal,
    ).catch((error) => {
      if (error instanceof AudioError) throw error;
      // Only structural facts of the driver error (code and HTTP status), to tell media that expired on the
      // WhatsApp server from a transient failure; no text and no path.
      throw new AudioError(
        "download_failed",
        t("voice.audioPipeline.couldNotDownload"),
        downloadErrorFacts(error),
      );
    });
    return this.transcribeFile(downloaded.path, signal, Date.now() - downloadStart);
  }

  /** Local file: real size checked, then conversion and transcription. */
  async transcribeFile(path: string, signal: AbortSignal, downloadMs = 0): Promise<TranscriptResult> {
    ensureNotAborted(signal);
    const info = await stat(path).catch(() => null);
    if (!info?.isFile()) throw new AudioError("conversion_failed", t("voice.audioPipeline.fileDoesNotExist"));
    if (info.size > this.maxBytes)
      throw new AudioError("too_large", t("voice.audioPipeline.tooLarge", { maxBytes: this.maxBytes }), {
        sizeBytes: info.size,
        maxBytes: this.maxBytes,
      });
    const workDir = await mkdtemp(join(this.options.tmpRoot ?? tmpdir(), "wa-audio-"));
    try {
      await chmod(workDir, 0o700);
      const convertStart = Date.now();
      const wav = await this.options.converter.toWav16kMono(path, workDir, signal);
      const convertMs = Date.now() - convertStart;
      ensureNotAborted(signal);
      const transcribeStart = Date.now();
      const prompt = this.initialPrompt();
      const result = await this.options.transcriber.transcribe(wav, {
        language: this.language,
        signal,
        ...(prompt === null ? {} : { prompt }),
      });
      const transcribeMs = Date.now() - transcribeStart;
      // `durationMs` is the audio duration (the low-confidence flag divides characters by it). `transcribe-cli`
      // reported the processing time instead; the WAV header has the right answer for every transcriber.
      const wavMs = await wavDurationMs(wav);
      return {
        text: result.text,
        language: result.language,
        durationMs: wavMs === null ? result.durationMs : Math.round(wavMs * (this.options.tempo ?? 1)),
        transcriber: result.transcriber ?? this.options.transcriber.name,
        timings: { downloadMs, convertMs, transcribeMs },
        ...(prompt === null ? {} : { promptChars: prompt.length }),
      };
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  }

  private initialPrompt(): string | null {
    try {
      const prompt = this.options.initialPrompt?.();
      return typeof prompt === "string" && prompt.trim() !== "" ? prompt : null;
    } catch {
      return null;
    }
  }

  /**
   * Path supplied by an actor that is not the human account owner: it must be inside `mediaDir`
   * (checked with `realpath`, so symlinks and `..` cannot escape).
   */
  async transcribeInside(mediaDir: string, path: string, signal: AbortSignal): Promise<TranscriptResult> {
    const root = await realpath(mediaDir).catch(() => null);
    const real = await realpath(path).catch(() => null);
    if (!root || !real || !isInside(root, real))
      throw new AudioError("unsupported_kind", t("voice.audioPipeline.outsideMediaDir"));
    return this.transcribeFile(real, signal);
  }

  async available(): Promise<{ ok: boolean; detail: string }> {
    return this.options.transcriber.available();
  }

  private withTimeout<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new AudioError("timeout", t("voice.audioPipeline.downloadTimedOut"))),
        this.downloadTimeoutMs,
      );
      const onAbort = () =>
        reject(new AudioError("aborted", t("voice.audioPipeline.transcriptionCancelled")));
      signal.addEventListener("abort", onAbort, { once: true });
      work.then(resolve, reject).finally(() => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
      });
    });
  }
}
