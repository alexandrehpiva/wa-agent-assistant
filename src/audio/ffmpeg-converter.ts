/** Conversion to 16 kHz mono PCM WAV via ffmpeg (`execFile`, fixed arguments, no shell). */
import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import type { AudioConverter } from "../core/agent-ports.js";
import { t } from "../i18n/index.js";
import { AudioError } from "./errors.js";
import { minimalEnv } from "./run-process.js";

export interface FfmpegConverterOptions {
  /** Path to the binary; defaults to `ffmpeg` on PATH. */
  command?: string;
  timeoutMs?: number;
  /** Truncates the output at this length (guards against a small input that expands to hours of audio). */
  maxDurationSec?: number;
  /** Child environment; defaults to `minimalEnv()`. */
  env?: NodeJS.ProcessEnv;
  /**
   * Speed-up without changing pitch (`atempo`), from 1 to 2 (`assistant.audio.tempo`). 1 = no filter.
   * `maxDurationSec` truncates the (already sped-up) output: at 1.25, 600 s of WAV equal 750 s of original audio.
   */
  tempo?: number;
}

const DEFAULT_TIMEOUT_MS = 60_000;
export const CONVERTED_FILE_NAME = "audio.wav";

/**
 * Audio extensions accepted as input. The downloaded file name can come from the sender: playlist
 * (`m3u8`), `sdp`, `concat` and similar make ffmpeg open other files or URLs, so they are excluded.
 */
export const ALLOWED_AUDIO_EXTENSIONS: ReadonlySet<string> = new Set([
  ".ogg",
  ".oga",
  ".opus",
  ".mp3",
  ".m4a",
  ".aac",
  ".wav",
  ".flac",
  ".webm",
  ".weba",
  ".amr",
  ".3gp",
  ".mp4",
  ".mka",
]);

export class FfmpegConverter implements AudioConverter {
  private readonly command: string;
  private readonly timeoutMs: number;
  private readonly maxDurationSec: number | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private readonly tempo: number;

  constructor(options: FfmpegConverterOptions = {}) {
    this.command = options.command ?? "ffmpeg";
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxDurationSec = options.maxDurationSec;
    this.env = options.env ?? minimalEnv();
    const tempo = options.tempo ?? 1;
    if (!Number.isFinite(tempo) || tempo < 1 || tempo > 2)
      throw new RangeError("tempo must be between 1 and 2");
    this.tempo = tempo;
  }

  /** Fixed arguments; only the (absolute) paths vary. */
  buildArgs(inputPath: string, outputPath: string): string[] {
    // `-protocol_whitelist file,pipe`: the demuxer only reads local files, never the network or `concat:`/`subfile:`.
    const args = ["-nostdin", "-hide_banner", "-loglevel", "error", "-y"];
    args.push("-protocol_whitelist", "file,pipe", "-i", inputPath, "-vn");
    if (this.tempo !== 1) args.push("-af", `atempo=${this.tempo}`);
    args.push("-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le");
    if (this.maxDurationSec !== undefined) args.push("-t", String(this.maxDurationSec));
    args.push(outputPath);
    return args;
  }

  async toWav16kMono(inputPath: string, outDir: string, signal: AbortSignal): Promise<string> {
    const input = resolve(inputPath); // absolute: never starts with "-", so it cannot become an option
    const output = join(resolve(outDir), CONVERTED_FILE_NAME);
    if (!ALLOWED_AUDIO_EXTENSIONS.has(extname(input).toLowerCase())) {
      throw new AudioError("unsupported_kind", t("voice.ffmpegConverter.unsupportedFormat"));
    }
    signal.throwIfAborted();
    await new Promise<void>((done, fail) => {
      execFile(
        this.command,
        this.buildArgs(input, output),
        { timeout: this.timeoutMs, signal, env: this.env, maxBuffer: 1024 * 1024, killSignal: "SIGKILL" },
        (error, _stdout, _stderr) => {
          if (!error) return done();
          const err = error as NodeJS.ErrnoException & { killed?: boolean; name: string };
          if (err.name === "AbortError")
            return fail(new AudioError("aborted", t("voice.ffmpegConverter.conversionCancelled")));
          if (err.code === "ENOENT")
            return fail(new AudioError("unavailable", t("voice.ffmpegConverter.ffmpegNotInstalled")));
          if (err.killed)
            return fail(new AudioError("timeout", t("voice.ffmpegConverter.conversionTimedOut")));
          // ffmpeg stderr can cite paths and metadata: it is kept out of the message.
          fail(new AudioError("conversion_failed", t("voice.ffmpegConverter.couldNotDecode")));
        },
      );
    });
    const info = await stat(output).catch(() => null);
    if (!info || info.size === 0)
      throw new AudioError("conversion_failed", t("voice.ffmpegConverter.producedNoAudio"));
    return output;
  }

  /** For the doctor: does the binary answer `-version`? */
  async available(): Promise<{ ok: boolean; detail: string }> {
    return new Promise((done) => {
      execFile(this.command, ["-version"], { timeout: 5000, env: this.env }, (error, stdout) => {
        if (error)
          return done({
            ok: false,
            detail: t("voice.ffmpegConverter.ffmpegNotFound", { command: this.command }),
          });
        done({ ok: true, detail: stdout.split("\n")[0]?.trim() || t("voice.ffmpegConverter.ffmpegOk") });
      });
    });
  }
}
