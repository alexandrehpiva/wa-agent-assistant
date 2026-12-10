/**
 * Transcriber with a fallback: tries the primary (whisper.cpp) and, if it is not installed or crashed while
 * running, uses the fallback (`transcribe-cli` with Whisper `small`). Timeout, abort and audio without speech do
 * NOT fall back: `small` would take even longer and give the same result for silence.
 */
import type { Transcriber, TranscriberResult } from "../core/agent-ports.js";
import { t } from "../i18n/index.js";
import { AudioError, type AudioFailureReason } from "./errors.js";

const FALLBACK_REASONS: ReadonlySet<AudioFailureReason> = new Set(["unavailable", "transcription_failed"]);

export interface FallbackNotice {
  primary: string;
  fallback: string;
  reason: AudioFailureReason;
}

export class FallbackTranscriber implements Transcriber {
  constructor(
    private readonly primary: Transcriber,
    private readonly fallback: Transcriber,
    private readonly onFallback: (notice: FallbackNotice) => void = () => {},
  ) {}

  get name(): string {
    return this.primary.name;
  }

  async transcribe(
    wavPath: string,
    opts: { language: string | "auto"; signal: AbortSignal; prompt?: string },
  ): Promise<TranscriberResult> {
    try {
      const result = await this.primary.transcribe(wavPath, opts);
      return { ...result, transcriber: result.transcriber ?? this.primary.name };
    } catch (error) {
      if (opts.signal.aborted || !(error instanceof AudioError) || !FALLBACK_REASONS.has(error.reason))
        throw error;
      this.onFallback({ primary: this.primary.name, fallback: this.fallback.name, reason: error.reason });
      const result = await this.fallback.transcribe(wavPath, opts);
      return { ...result, transcriber: result.transcriber ?? this.fallback.name };
    }
  }

  /** Primary ready = ok. Primary missing = warning, saying whether the fallback covers it. */
  async available(): Promise<{ ok: boolean; detail: string }> {
    const primary = await this.primary.available();
    const fallback = await this.fallback.available();
    if (primary.ok) {
      const tail = fallback.ok
        ? t("voice.fallbackTranscriber.fallbackReady", { detail: fallback.detail })
        : t("voice.fallbackTranscriber.fallbackUnavailable", { detail: fallback.detail });
      return { ok: true, detail: `${primary.detail}; ${tail}` };
    }
    const notice = fallback.ok
      ? t("voice.fallbackTranscriber.voiceNotesWillUseFallback", { detail: fallback.detail })
      : t("voice.fallbackTranscriber.voiceNotesWillUseFallbackUnavailable", { detail: fallback.detail });
    return { ok: false, detail: `${primary.detail}; ${notice}` };
  }
}

/** A transcriber that never transcribes: stands for a binary that was not found (the doctor shows why). */
export class UnavailableTranscriber implements Transcriber {
  constructor(
    readonly name: string,
    private readonly detail: string,
  ) {}
  async transcribe(): Promise<TranscriberResult> {
    throw new AudioError("unavailable", t("voice.fallbackTranscriber.notInstalled", { name: this.name }));
  }
  async available(): Promise<{ ok: boolean; detail: string }> {
    return { ok: false, detail: this.detail };
  }
}
