/**
 * Voice note encoding: ffmpeg reads the engine's WAV/AIFF and, in a single call, writes the OGG/Opus in the
 * WhatsApp voice note format (mono, 48 kHz, `-application voip`, configured bitrate) and sends the same audio as
 * 8 kHz PCM to stdout, from which the duration (`seconds`) and the waveform (64 values from 0 to 100, the same
 * computation as Baileys) are derived. Baileys 7.0.0-rc14 only computes the waveform with the optional
 * `audio-decode` package, which is not installed here: without this the note shows a flat waveform.
 *
 * `execFile` without a shell, fixed arguments (only the absolute paths and the numeric bitrate vary),
 * `-protocol_whitelist file,pipe`, minimal env. ffmpeg's stderr (paths, metadata) never goes into a message.
 */

import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { minimalEnv } from "../audio/run-process.js";
import { t } from "../i18n/index.js";
import { TtsError } from "./errors.js";

export interface OpusEncoderOptions {
  /** Path of ffmpeg; default `ffmpeg` on the PATH. */
  command?: string;
  /** Default 32 (`assistant.tts.bitrateKbps`). */
  bitrateKbps?: number;
  timeoutMs?: number;
  /** Child environment; default: `minimalEnv()`. */
  env?: NodeJS.ProcessEnv;
}

export interface EncodedVoice {
  /** OGG/Opus ready for `sendMedia` as `voice`. */
  path: string;
  /** Duration in seconds (rounded up, as WhatsApp shows it). */
  seconds: number;
  /** 64 integer values from 0 to 100. */
  waveform: number[];
  bytes: number;
}

export const WAVEFORM_SAMPLES = 64;
export const DEFAULT_BITRATE_KBPS = 32;
const PCM_RATE = 8000;
const DEFAULT_TIMEOUT_MS = 120_000;
/** PCM 8 kHz s16le: 16 kB per second; 64 MiB cover more than an hour of audio per part. */
const MAX_PCM_BYTES = 64 * 1024 * 1024;
const INPUT_EXTENSIONS: ReadonlySet<string> = new Set([".wav", ".aiff", ".aif"]);

/** Waveform like Baileys: mean absolute value over 64 blocks, normalized by the largest block (0 to 100). */
export function waveformFromPcm(pcm: Buffer, samples = WAVEFORM_SAMPLES): number[] {
  const total = Math.floor(pcm.length / 2);
  const blockSize = Math.floor(total / samples);
  if (blockSize === 0) return new Array<number>(samples).fill(0);
  const averages: number[] = [];
  for (let b = 0; b < samples; b++) {
    let sum = 0;
    const start = b * blockSize;
    for (let i = 0; i < blockSize; i++) sum += Math.abs(pcm.readInt16LE((start + i) * 2));
    averages.push(sum / blockSize);
  }
  const max = Math.max(...averages);
  if (max === 0) return averages.map(() => 0);
  return averages.map((avg) => Math.min(100, Math.floor((avg / max) * 100)));
}

export class OpusEncoder {
  private readonly command: string;
  private readonly bitrateKbps: number;
  private readonly timeoutMs: number;
  private readonly env: NodeJS.ProcessEnv;

  constructor(options: OpusEncoderOptions = {}) {
    this.command = options.command ?? "ffmpeg";
    const bitrate = options.bitrateKbps ?? DEFAULT_BITRATE_KBPS;
    if (!Number.isInteger(bitrate) || bitrate < 8 || bitrate > 128)
      throw new RangeError("bitrateKbps must be an integer between 8 and 128");
    this.bitrateKbps = bitrate;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.env = options.env ?? minimalEnv();
  }

  /** Fixed arguments: output 1 = the note's OGG/Opus; output 2 = 8 kHz mono PCM on stdout (duration and waveform). */
  buildArgs(inputPath: string, outputPath: string): string[] {
    return [
      "-nostdin",
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-protocol_whitelist",
      "file,pipe",
      "-i",
      inputPath,
      "-vn",
      "-map_metadata",
      "-1",
      "-ac",
      "1",
      "-ar",
      "48000",
      "-c:a",
      "libopus",
      "-b:a",
      `${this.bitrateKbps}k`,
      "-application",
      "voip",
      "-f",
      "ogg",
      outputPath,
      "-ac",
      "1",
      "-ar",
      String(PCM_RATE),
      "-f",
      "s16le",
      "-c:a",
      "pcm_s16le",
      "pipe:1",
    ];
  }

  /** `inputPath` (the engine's WAV/AIFF) becomes `outputPath` (`.ogg`), both absolute and chosen by this code. */
  async encode(inputPath: string, outputPath: string, signal: AbortSignal): Promise<EncodedVoice> {
    const input = resolve(inputPath);
    const output = resolve(outputPath);
    if (!INPUT_EXTENSIONS.has(extname(input).toLowerCase()) || extname(output).toLowerCase() !== ".ogg")
      throw new TtsError("encode_failed", t("voice.opusEncoder.unexpectedFileType"));
    if (signal.aborted) throw new TtsError("aborted", t("voice.opusEncoder.encodingCancelled"));
    const pcm = await new Promise<Buffer>((done, fail) => {
      execFile(
        this.command,
        this.buildArgs(input, output),
        {
          timeout: this.timeoutMs,
          signal,
          env: this.env,
          maxBuffer: MAX_PCM_BYTES,
          killSignal: "SIGKILL",
          encoding: "buffer",
        },
        (error, stdout) => {
          if (!error) return done(stdout);
          const err = error as NodeJS.ErrnoException & { killed?: boolean; name: string };
          if (err.name === "AbortError")
            return fail(new TtsError("aborted", t("voice.opusEncoder.encodingCancelled")));
          if (err.code === "ENOENT")
            return fail(new TtsError("unavailable", t("voice.opusEncoder.ffmpegNotInstalled")));
          if (err.killed) return fail(new TtsError("timeout", t("voice.opusEncoder.encodingTimedOut")));
          fail(new TtsError("encode_failed", t("voice.opusEncoder.couldNotEncode")));
        },
      );
    });
    const info = await stat(output).catch(() => null);
    if (!info?.isFile() || info.size === 0)
      throw new TtsError("encode_failed", t("voice.opusEncoder.producedNoAudio"));
    const samples = Math.floor(pcm.length / 2);
    if (samples === 0) throw new TtsError("encode_failed", t("voice.opusEncoder.producedNoAudio"));
    return {
      path: output,
      seconds: Math.max(1, Math.ceil(samples / PCM_RATE)),
      waveform: waveformFromPcm(pcm),
      bytes: info.size,
    };
  }

  /** For the doctor: ffmpeg answers and was built with libopus. */
  async available(): Promise<{ ok: boolean; detail: string }> {
    return new Promise((done) => {
      execFile(this.command, ["-version"], { timeout: 5000, env: this.env }, (error, stdout) => {
        if (error)
          return done({
            ok: false,
            detail: t("voice.opusEncoder.ffmpegNotFound", { command: this.command }),
          });
        if (!stdout.includes("libopus"))
          return done({ ok: false, detail: t("voice.opusEncoder.builtWithoutLibopus") });
        done({ ok: true, detail: stdout.split("\n")[0]?.trim() || t("voice.opusEncoder.ffmpegOk") });
      });
    });
  }
}
