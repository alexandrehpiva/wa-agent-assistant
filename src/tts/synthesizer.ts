/**
 * Speech engine port. A request carries all the parts (voice notes) of a text; the engine writes one audio file
 * per part inside `workDir` (the pipeline's 0700 folder) and yields each part as soon as it is ready, so the
 * first note can go out while the others are still being generated.
 */
import type { TextChunk } from "./chunker.js";

export interface SynthesisPart {
  /** 1, 2, 3... (the output file name is derived from it: `part-<index>.<ext>`). */
  index: number;
  chunks: TextChunk[];
  /** Estimated characters and duration (for each part's proportional timeout). */
  chars: number;
  estimatedSeconds: number;
}

export interface SynthesisRequest {
  parts: SynthesisPart[];
  /** Temporary folder of the request (absolute, 0700). Nothing is written outside it. */
  workDir: string;
  /** Voice requested for this request (only the primary engine understands it; validated against the config beforehand). */
  voice?: string;
  /** Speed from 0.8 to 1.3 (1 = normal). */
  speed?: number;
}

export interface SynthesizedPart {
  index: number;
  /** Audio file (WAV or AIFF) inside `workDir`. */
  path: string;
  /** Duration reported by the engine, if it knows (the encoder measures again). */
  seconds?: number;
  /** Engine that generated the part (`mlx-audio:Kokoro-82M-bf16`, `say:Luciana`). */
  engine: string;
}

export interface Synthesizer {
  readonly name: string;
  /**
   * Generates the parts in order, one at a time. A failure becomes a `TtsError` (`unavailable`, `synthesis_failed`,
   * `timeout`, `aborted`); parts already yielded remain valid.
   */
  synthesize(request: SynthesisRequest, signal: AbortSignal): AsyncIterable<SynthesizedPart>;
  /** For the doctor: the engine looks installed (without generating audio). */
  available(): Promise<{ ok: boolean; detail: string }>;
}

/** Audio file name of a part. */
export function partFileName(index: number, extension: "wav" | "aiff" | "ogg"): string {
  return `part-${index}.${extension}`;
}

/** Timeout of a part: proportional to the estimated duration, with a 60 s floor and a `maxMs` ceiling. */
export function partTimeoutMs(part: Pick<SynthesisPart, "estimatedSeconds">, maxMs: number): number {
  const proportional = Math.ceil(part.estimatedSeconds * 1000);
  return Math.min(maxMs, Math.max(PART_TIMEOUT_FLOOR_MS, proportional));
}

export const PART_TIMEOUT_FLOOR_MS = 60_000;
