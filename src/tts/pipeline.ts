/**
 * TtsPipeline: text to voice notes. Redacts secrets, cuts at `maxChars`, normalizes (pt-BR), splits into sentences
 * and parts, synthesizes part by part and encodes each one as OGG/Opus, delivering the parts as a stream (the first
 * note can be sent while the others are still being generated). It only talks to the `Synthesizer` and
 * `VoiceEncoder` ports; the secret redactor is injected (it does not import `src/agent`).
 *
 * Each request has a 0700 folder `<tmpRoot>/<uuid>/`, removed in `finally` (success, failure, cancellation or the
 * consumer giving up). One request at a time; up to `maxQueued` waiting, then `busy`.
 */

import { randomUUID } from "node:crypto";
import { chmod, mkdir, readdir, rm, stat, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { t } from "../i18n/index.js";
import { type PlannedPart, planParts } from "./chunker.js";
import { TtsError } from "./errors.js";
import { normalizePtBr } from "./normalize-ptbr.js";
import type { EncodedVoice } from "./opus-encoder.js";
import { partFileName, type Synthesizer } from "./synthesizer.js";

export interface VoiceEncoder {
  encode(inputPath: string, outputPath: string, signal: AbortSignal): Promise<EncodedVoice>;
  available(): Promise<{ ok: boolean; detail: string }>;
}

export interface TtsPipelineOptions {
  synthesizer: Synthesizer;
  encoder: VoiceEncoder;
  /** Parent of the per-request folders (`<state>/tts-tmp`), created 0700 if missing. */
  tmpRoot: string;
  /** Redactor of secrets in replies, applied before anything else (a key is never read aloud). */
  redact?: (text: string) => string;
  /** Default 20000 (`assistant.tts.maxChars`). */
  maxChars?: number;
  /** Default 300 (`assistant.tts.maxPartSeconds`). */
  maxPartSeconds?: number;
  /** Default 1800 (`assistant.tts.maxTotalSeconds`). */
  maxTotalSeconds?: number;
  /** Requests waiting behind the one in progress. Default 3. */
  maxQueued?: number;
}

export interface SpeakOptions {
  /** Voice of the primary engine (already validated against the config by the caller). */
  voice?: string;
  /** 0,8 a 1,3. */
  speed?: number;
}

export interface TtsPrepared {
  parts: PlannedPart[];
  estimatedSeconds: number;
  /** Cut by `maxChars` or `maxTotalSeconds` (the last part ends with the spoken notice). */
  truncated: boolean;
  /** Characters of the normalized text that will be spoken. */
  chars: number;
}

export interface SpokenPart {
  /** 1, 2, 3... */
  index: number;
  total: number;
  /** OGG/Opus inside the request folder; it exists until the consumer asks for the next part (or gives up). */
  path: string;
  seconds: number;
  waveform: number[];
  bytes: number;
  /** Engine that generated the part (`mlx-audio:Kokoro-82M-bf16` or, on fallback, `say:Luciana`). */
  engine: string;
}

export const DEFAULT_TTS_MAX_CHARS = 20_000;
export const DEFAULT_TTS_MAX_QUEUED = 3;
/** Leftovers of interrupted requests (daemon killed midway) older than this are deleted at startup. */
export const TTS_TMP_MAX_AGE_MS = 3_600_000;

/** Cuts at `max` characters, at the last space before the limit when there is one. */
function cutAt(text: string, max: number): string {
  if (text.length <= max) return text;
  const slice = text.slice(0, max);
  const space = slice.lastIndexOf(" ");
  return space > max * 0.8 ? slice.slice(0, space) : slice;
}

function aborted(): TtsError {
  return new TtsError("aborted", t("voice.ttsPipeline.speechSynthesisCancelled"));
}

export class TtsPipeline {
  private readonly maxChars: number;
  private readonly maxQueued: number;
  private active = false;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly options: TtsPipelineOptions) {
    this.maxChars = options.maxChars ?? DEFAULT_TTS_MAX_CHARS;
    this.maxQueued = options.maxQueued ?? DEFAULT_TTS_MAX_QUEUED;
  }

  /** Motor principal configurado. */
  get engine(): string {
    return this.options.synthesizer.name;
  }

  /** Pedidos em curso mais os que esperam. */
  get pending(): number {
    return (this.active ? 1 : 0) + this.waiters.length;
  }

  /** Um pedido novo agora seria recusado com `busy`. */
  isBusy(): boolean {
    return this.active && this.waiters.length >= this.maxQueued;
  }

  /**
   * Redacts, cuts, normalizes and plans the parts without generating audio (so the route can answer right away
   * with the parts and estimated duration). Text with nothing speakable throws `empty_text`.
   */
  prepare(text: string): TtsPrepared {
    const redacted = this.options.redact ? this.options.redact(text) : text;
    const cut = cutAt(redacted, this.maxChars);
    const normalized = normalizePtBr(cut);
    const plan = planParts(normalized, {
      maxPartSeconds: this.options.maxPartSeconds,
      maxTotalSeconds: this.options.maxTotalSeconds,
      truncated: cut.length < redacted.length,
    });
    if (plan.parts.length === 0) throw new TtsError("empty_text", t("voice.ttsPipeline.noTextToRead"));
    return { ...plan, chars: normalized.length };
  }

  /**
   * Generates the voice notes in order. Each delivered part stays on disk until the next one is requested; the
   * request folder is removed at the end (or when the consumer stops iterating). Errors are `TtsError`.
   */
  async *speak(text: string, signal: AbortSignal, options: SpeakOptions = {}): AsyncGenerator<SpokenPart> {
    const prepared = this.prepare(text);
    const release = await this.acquire(signal);
    let workDir: string | null = null;
    try {
      if (signal.aborted) throw aborted();
      workDir = await this.makeWorkDir();
      const total = prepared.parts.length;
      const request = {
        parts: prepared.parts.map((p) => ({
          index: p.index,
          chunks: p.chunks,
          chars: p.chars,
          estimatedSeconds: p.estimatedSeconds,
        })),
        workDir,
        voice: options.voice,
        speed: options.speed,
      };
      try {
        for await (const part of this.options.synthesizer.synthesize(request, signal)) {
          if (resolve(dirname(part.path)) !== workDir)
            throw new TtsError("synthesis_failed", t("voice.ttsPipeline.wroteOutsideFolder"));
          if (signal.aborted) throw aborted();
          const ogg = join(workDir, partFileName(part.index, "ogg"));
          const encoded = await this.options.encoder.encode(part.path, ogg, signal);
          await unlink(part.path).catch(() => {});
          yield { index: part.index, total, ...encoded, path: ogg, engine: part.engine };
        }
      } catch (error) {
        if (error instanceof TtsError) throw error;
        if (signal.aborted) throw aborted();
        throw new TtsError("synthesis_failed", t("voice.ttsPipeline.synthesisFailed"));
      }
    } finally {
      if (workDir) await rm(workDir, { recursive: true, force: true });
      release();
    }
  }

  /** For the doctor: engine and encoder. */
  async available(): Promise<{ ok: boolean; detail: string }> {
    const engine = await this.options.synthesizer.available();
    const encoder = await this.options.encoder.available();
    if (!encoder.ok) return { ok: false, detail: `${engine.detail}; ${encoder.detail}` };
    return engine;
  }

  private async makeWorkDir(): Promise<string> {
    const root = resolve(this.options.tmpRoot);
    await mkdir(root, { recursive: true, mode: 0o700 });
    await chmod(root, 0o700);
    const dir = join(root, randomUUID());
    await mkdir(dir, { mode: 0o700 });
    await chmod(dir, 0o700); // the umask does not loosen it, but it does not make it stricter than this either
    return dir;
  }

  private async acquire(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) throw aborted();
    if (this.isBusy()) throw new TtsError("busy", t("voice.ttsPipeline.anotherReplyBeingGenerated"));
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) next();
      else this.active = false;
    };
    if (!this.active) {
      this.active = true;
      return release;
    }
    await new Promise<void>((resolveWait, rejectWait) => {
      const onAbort = () => {
        const at = this.waiters.indexOf(wake);
        if (at >= 0) this.waiters.splice(at, 1);
        rejectWait(aborted());
      };
      const wake = () => {
        signal.removeEventListener("abort", onAbort);
        resolveWait();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(wake);
    });
    return release;
  }
}

/**
 * Deletes forgotten request folders in `tmpRoot` (daemon killed mid-request) older than `maxAgeMs`.
 * Chamada na partida do daemon. Devolve quantas apagou.
 */
export async function sweepTtsTmp(
  tmpRoot: string,
  maxAgeMs = TTS_TMP_MAX_AGE_MS,
  now = Date.now(),
): Promise<number> {
  const entries = await readdir(tmpRoot).catch(() => [] as string[]);
  let removed = 0;
  for (const name of entries) {
    const path = join(tmpRoot, name);
    const info = await stat(path).catch(() => null);
    if (!info || now - info.mtimeMs < maxAgeMs) continue;
    await rm(path, { recursive: true, force: true });
    removed += 1;
  }
  return removed;
}
