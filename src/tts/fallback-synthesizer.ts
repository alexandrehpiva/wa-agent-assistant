/**
 * Engine with a fallback: tries the primary (Piper or mlx-audio) and, if it is not installed or broke, the fallback
 * (`say`) generates the remaining parts. Parts already yielded by the primary stay (the recipient may already have
 * received that note); only the rest changes voice. Timeout and cancellation do NOT fall back (same as the transcriber).
 */
import { t } from "../i18n/index.js";
import { TtsError, type TtsFailureReason } from "./errors.js";
import type { SynthesisRequest, SynthesizedPart, Synthesizer } from "./synthesizer.js";

const FALLBACK_REASONS: ReadonlySet<TtsFailureReason> = new Set(["unavailable", "synthesis_failed"]);

export interface TtsFallbackNotice {
  primary: string;
  fallback: string;
  reason: TtsFailureReason;
  /** Parts the primary had already yielded. */
  delivered: number;
}

export class FallbackSynthesizer implements Synthesizer {
  constructor(
    private readonly primary: Synthesizer,
    private readonly fallback: Synthesizer,
    private readonly onFallback: (notice: TtsFallbackNotice) => void = () => {},
  ) {}

  get name(): string {
    return this.primary.name;
  }

  async *synthesize(request: SynthesisRequest, signal: AbortSignal): AsyncGenerator<SynthesizedPart> {
    const done = new Set<number>();
    try {
      for await (const part of this.primary.synthesize(request, signal)) {
        done.add(part.index);
        yield part;
      }
      return;
    } catch (error) {
      if (signal.aborted || !(error instanceof TtsError) || !FALLBACK_REASONS.has(error.reason)) throw error;
      this.onFallback({
        primary: this.primary.name,
        fallback: this.fallback.name,
        reason: error.reason,
        delivered: done.size,
      });
    }
    const remaining = request.parts.filter((part) => !done.has(part.index));
    // The requested voice belongs to the primary engine; the fallback uses its own.
    yield* this.fallback.synthesize(
      { parts: remaining, workDir: request.workDir, speed: request.speed },
      signal,
    );
  }

  /** Primary ready = ok. Primary missing = warning, saying whether the fallback covers it. */
  async available(): Promise<{ ok: boolean; detail: string }> {
    const primary = await this.primary.available();
    const fallback = await this.fallback.available();
    if (primary.ok) {
      const tail = fallback.ok
        ? t("voice.fallbackSynthesizer.fallbackReady", { detail: fallback.detail })
        : t("voice.fallbackSynthesizer.fallbackUnavailable", { detail: fallback.detail });
      return { ok: true, detail: `${primary.detail}; ${tail}` };
    }
    const notice = fallback.ok
      ? t("voice.fallbackSynthesizer.voiceRepliesWillUseFallback", { detail: fallback.detail })
      : t("voice.fallbackSynthesizer.voiceRepliesWillUseFallbackUnavailable", { detail: fallback.detail });
    return { ok: false, detail: `${primary.detail}; ${notice}` };
  }
}

/** Engine that never speaks: stands for a Python or binary that was not found (the doctor shows the reason). */
export class UnavailableSynthesizer implements Synthesizer {
  constructor(
    readonly name: string,
    private readonly detail: string,
  ) {}

  // biome-ignore lint/correctness/useYield: always fails before yielding a part
  async *synthesize(): AsyncGenerator<SynthesizedPart> {
    throw new TtsError("unavailable", t("voice.fallbackSynthesizer.notInstalled", { name: this.name }));
  }

  async available(): Promise<{ ok: boolean; detail: string }> {
    return { ok: false, detail: this.detail };
  }
}
