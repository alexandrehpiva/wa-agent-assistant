/**
 * The transcript of an owner voice note must never be lost.
 *
 * If the host runs out of memory, the assistant run can fail and the transcript correction of an owner voice note is
 * killed; if nobody retries, the daemon refuses to hand the audio over and the model ends up guessing the content.
 * This service is the ONLY path that transcribes, corrects and stores the transcript of an owner voice note: the
 * regular turn (pipeline) uses `correct` and `record`; recovery uses `ensure`, which downloads the media again,
 * transcribes with the same `AudioPipeline`, corrects with the same `TranscriptFixer` and stores into the same
 * `voice_transcripts`. Three triggers call `ensure`:
 * - the sweep at startup and every `RECOVERY_INTERVAL_MS`, for the notes of the last `RECOVERY_WINDOW_MS` with at most
 *   `RECOVERY_MAX_ATTEMPTS` attempts without text;
 * - the turn, before the `<owner_messages>` block and the quoted chain;
 * - the tools (`wa_sessions_inbox_send` with `ownerMessageIds`, `wa_read_message`), which always try.
 *
 * Who the owner is comes from structural database facts (own chat, `fromMe`, not forwarded, outside the sent ledger,
 * `agent_inbox` row accepted as his speech). A note refused by the filter (`skipped_policy`, for example a voice sent
 * while an authenticator code was awaited) is never transcribed here, and nothing is transcribed while a code is
 * awaited: the authenticator-code lock still holds.
 */

import { isAudioError } from "../audio/errors.js";
import type { AudioPipeline } from "../audio/pipeline.js";
import type { InboxRow } from "../core/agent-ports.js";
import { type Message, WaError } from "../core/types.js";
import { t } from "../i18n/index.js";
import { isOwnerRow } from "./inbox/owner-messages.js";
import type { AgentStoreEx, VoiceAttemptOutcome } from "./store/agent-store.js";
import type { TranscriptFixer, TranscriptFixResult } from "./transcript-fix.js";

/** Window of the automatic recovery (older notes are left for the on-demand request). */
export const RECOVERY_WINDOW_MS = 48 * 60 * 60 * 1000;
/** Interval of the periodic sweep. */
export const RECOVERY_INTERVAL_MS = 15 * 60 * 1000;
/** The sweep only looks at notes at least this old (the turn's own transcription may still be running). */
export const RECOVERY_MIN_AGE_MS = 15 * 60 * 1000;
/** Attempts without text after which the sweep and the turn stop trying (an explicit request always tries). */
export const RECOVERY_MAX_ATTEMPTS = 3;
/** Notes per sweep (one at a time). */
export const RECOVERY_BATCH = 10;
/** Deadline of an on-demand transcription (download, conversion, Whisper and correction). */
export const ON_DEMAND_TIMEOUT_MS = 180_000;
/** Total deadline of the fill done in the turn, before the prompt (the turn waits no longer than this). */
export const TURN_FILL_DEADLINE_MS = 45_000;
/** How many notes the turn tries to transcribe before the prompt. */
export const TURN_FILL_MAX = 3;

export type VoiceEnsureResult =
  | { status: "ok"; text: string; fresh: boolean }
  | { status: "media_unavailable" }
  | { status: "failed"; reason: string }
  | { status: "not_owner_voice" };

export interface OwnerVoiceDeps {
  audio?: Pick<AudioPipeline, "transcribeMessage">;
  fixer?: Pick<TranscriptFixer, "correct">;
  store: Pick<AgentStoreEx, "voiceTranscripts" | "inbox" | "ledger">;
  /** Stored message (with `media`), or `null`. */
  message(chatJid: string, id: string): Promise<Message | null>;
  selfJid(): string | null;
  clock: { now(): number; setTimer(fn: () => void, delayMs: number): () => void };
  logger: { info(obj: object, msg?: string): void; warn(obj: object, msg?: string): void };
  /** An authenticator code is awaited: nothing is transcribed (the voice could contain the code). */
  codeRequestPending?(): boolean;
  /** Assistant paused: the automatic sweep does not run (an explicit request from the run still does). */
  isPaused?(): boolean;
}

/**
 * Download error meaning the media no longer exists: the driver no longer keeps the original message, or the WhatsApp
 * server answered 404/410 even after the re-upload request to the phone. Applies to the `AudioError` of the
 * `AudioPipeline` (facts in `details.downloadError`) and to the `WaError` of the direct download.
 */
export function isMediaGone(error: unknown): boolean {
  let facts: { code?: string; statusCode?: number } | undefined;
  if (isAudioError(error)) {
    if (error.reason !== "download_failed") return false;
    facts = error.details?.downloadError as { code?: string; statusCode?: number } | undefined;
  } else if (error instanceof WaError) {
    const status = error.details?.statusCode;
    facts = { code: error.code, ...(typeof status === "number" ? { statusCode: status } : {}) };
  }
  if (!facts) return false;
  if (facts.code === "NOT_FOUND") return true;
  return facts.statusCode === 404 || facts.statusCode === 410;
}

/** An error that retrying will not fix (size or duration above the cap). */
function isPermanent(error: unknown): boolean {
  return isAudioError(error) && (error.reason === "too_large" || error.reason === "too_long");
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class OwnerVoiceTranscripts {
  private readonly inFlight = new Map<string, Promise<VoiceEnsureResult>>();
  private sweeping: Promise<unknown> | null = null;
  private cancelTimer: (() => void) | null = null;
  private stopped = false;
  private readonly controllers = new Set<AbortController>();

  constructor(private readonly deps: OwnerVoiceDeps) {}

  /** Corrects the transcript; with no fixer bound, or if it throws, the raw text stands. */
  async correct(raw: string, signal: AbortSignal): Promise<TranscriptFixResult> {
    const fixer = this.deps.fixer;
    if (!fixer) return { text: raw, outcome: "disabled" };
    try {
      return await fixer.correct(raw, signal);
    } catch (error) {
      this.deps.logger.warn({ err: errorText(error) }, "transcript fix failed");
      return { text: raw, outcome: "failed" };
    }
  }

  /** Stores the raw text and the one that was used; a storage failure never breaks the caller. */
  record(chatJid: string, messageId: string, raw: string, fixed: TranscriptFixResult): void {
    try {
      this.deps.store.voiceTranscripts.record({
        chatJid,
        messageId,
        rawText: raw,
        usedText: fixed.text,
        outcome: fixed.outcome,
        at: this.deps.clock.now(),
      });
    } catch (error) {
      this.deps.logger.warn({ err: errorText(error) }, "voice transcript record failed");
    }
    this.deps.logger.info({ outcome: fixed.outcome }, "voice transcript correction");
  }

  /** Stored text of the voice note, or `null`. */
  stored(chatJid: string, messageId: string): string | null {
    const text = this.deps.store.voiceTranscripts.get(chatJid, messageId)?.usedText ?? "";
    return text.trim() === "" ? null : text;
  }

  /** The last attempt found the media expired. */
  mediaUnavailable(chatJid: string, messageId: string): boolean {
    return this.deps.store.voiceTranscripts.attempts(chatJid, messageId)?.lastOutcome === "media_unavailable";
  }

  /**
   * Transcript of the owner's voice note: the stored one, or download, transcribe, correct and store it now. Never
   * throws. Concurrent requests for the same id wait for the same transcription.
   */
  ensure(
    chatJid: string,
    messageId: string,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<VoiceEnsureResult> {
    const saved = this.stored(chatJid, messageId);
    if (saved !== null) return Promise.resolve({ status: "ok", text: saved, fresh: false });
    const key = `${chatJid}\u0000${messageId}`;
    const running = this.inFlight.get(key);
    if (running) return running;
    const work = this.transcribe(chatJid, messageId, options).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, work);
    return work;
  }

  /** Is the message an owner voice note in his own chat (database facts, never the text)? */
  private async ownerVoice(
    chatJid: string,
    messageId: string,
  ): Promise<{ message: Message; row: InboxRow } | null> {
    const self = this.deps.selfJid();
    if (self === null || chatJid !== self) return null;
    const row = this.deps.store.inbox.get(chatJid, messageId);
    if (!row || !isOwnerRow(row) || row.status === "skipped_policy") return null;
    if (this.deps.store.ledger.has(chatJid, messageId)) return null;
    const message = await this.deps.message(chatJid, messageId).catch(() => null);
    if (!message || message.deleted || message.chatJid !== self || !message.fromMe || message.forwarded)
      return null;
    if (message.kind !== "voice" && message.kind !== "audio") return null;
    return { message, row };
  }

  private async transcribe(
    chatJid: string,
    messageId: string,
    options: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<VoiceEnsureResult> {
    const owner = await this.ownerVoice(chatJid, messageId);
    if (!owner) return { status: "not_owner_voice" };
    const audio = this.deps.audio;
    if (!audio) return { status: "failed", reason: t("agentRuntime.voiceTranscripts.audioOff") };
    if (this.deps.codeRequestPending?.() === true)
      return { status: "failed", reason: t("agentRuntime.voiceTranscripts.codePending") };
    const controller = new AbortController();
    this.controllers.add(controller);
    const onAbort = () => controller.abort();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const cancelTimeout = this.deps.clock.setTimer(
      () => controller.abort(),
      options.timeoutMs ?? ON_DEMAND_TIMEOUT_MS,
    );
    const started = this.deps.clock.now();
    try {
      const { message } = owner;
      const result = await audio.transcribeMessage(
        { id: message.id, chatJid: message.chatJid, kind: message.kind, media: message.media },
        controller.signal,
      );
      if (controller.signal.aborted) {
        return this.failed(chatJid, messageId, "failed", t("agentRuntime.voiceTranscripts.tookTooLong"));
      }
      const raw = result.text.trim();
      if (raw === "") {
        return this.failed(chatJid, messageId, "empty", t("agentRuntime.voiceTranscripts.nothingHeard"));
      }
      if (this.deps.codeRequestPending?.() === true)
        return { status: "failed", reason: t("agentRuntime.voiceTranscripts.codePending") };
      const fixed = await this.correct(raw, controller.signal);
      this.record(chatJid, messageId, raw, fixed);
      this.deps.logger.info(
        {
          event: "voice_transcript_recovered",
          ms: this.deps.clock.now() - started,
          correction: fixed.outcome,
        },
        "voice transcript recovered",
      );
      return { status: "ok", text: fixed.text, fresh: true };
    } catch (error) {
      if (isMediaGone(error)) {
        this.note(chatJid, messageId, "media_unavailable");
        this.deps.logger.info(
          { event: "voice_media_unavailable" },
          "voice note media is no longer available",
        );
        return { status: "media_unavailable" };
      }
      const reason = controller.signal.aborted
        ? t("agentRuntime.voiceTranscripts.tookTooLong")
        : isAudioError(error)
          ? error.message
          : t("agentRuntime.voiceTranscripts.unexpectedError");
      if (isPermanent(error)) {
        // Size or duration cap: counts as all the attempts (repeating is pointless).
        for (let i = 0; i < RECOVERY_MAX_ATTEMPTS; i++) this.note(chatJid, messageId, "failed");
        return { status: "failed", reason };
      }
      return this.failed(chatJid, messageId, "failed", reason);
    } finally {
      cancelTimeout();
      options.signal?.removeEventListener("abort", onAbort);
      this.controllers.delete(controller);
    }
  }

  private failed(
    chatJid: string,
    messageId: string,
    outcome: VoiceAttemptOutcome,
    reason: string,
  ): VoiceEnsureResult {
    this.note(chatJid, messageId, outcome);
    this.deps.logger.warn(
      { event: "voice_transcript_retry_failed", outcome },
      "voice transcript retry failed",
    );
    return { status: "failed", reason };
  }

  private note(chatJid: string, messageId: string, outcome: VoiceAttemptOutcome): void {
    try {
      this.deps.store.voiceTranscripts.noteAttempt({
        chatJid,
        messageId,
        outcome,
        at: this.deps.clock.now(),
      });
    } catch (error) {
      this.deps.logger.warn({ err: errorText(error) }, "voice attempt record failed");
    }
  }

  /** Is it still worth trying on its own (without an explicit request)? */
  private retryable(chatJid: string, messageId: string): boolean {
    const state = this.deps.store.voiceTranscripts.attempts(chatJid, messageId);
    if (!state) return true;
    return state.lastOutcome !== "media_unavailable" && state.count < RECOVERY_MAX_ATTEMPTS;
  }

  /** Owner voice notes without text between `since` and `until` that still deserve an automatic attempt. */
  private candidates(since: number, until: number, limit: number): InboxRow[] {
    const self = this.deps.selfJid();
    if (self === null) return [];
    // Note still queued or recently running: its own turn is transcribing it (do not run in parallel).
    const busySince = this.deps.clock.now() - RECOVERY_MIN_AGE_MS;
    return this.deps.store.voiceTranscripts
      .missingTranscripts(self, since, until, limit * 3)
      .filter((row) => isOwnerRow(row) && row.status !== "skipped_policy")
      .filter((row) => !((row.status === "queued" || row.status === "running") && row.receivedAt > busySince))
      .filter((row) => this.retryable(row.chatJid, row.messageId))
      .slice(0, limit);
  }

  /**
   * Sweep: transcribes, one at a time, the owner voice notes of the last 48 h that were left without text. One sweep
   * at a time; when paused, without audio or with a code awaited, it does nothing.
   */
  async sweep(): Promise<{ tried: number; recovered: number }> {
    if (this.sweeping) {
      await this.sweeping.catch(() => undefined);
      return { tried: 0, recovered: 0 };
    }
    const work = this.runSweep();
    this.sweeping = work;
    try {
      return await work;
    } finally {
      this.sweeping = null;
    }
  }

  private async runSweep(): Promise<{ tried: number; recovered: number }> {
    if (!this.deps.audio || this.deps.isPaused?.() === true || this.deps.codeRequestPending?.() === true)
      return { tried: 0, recovered: 0 };
    const now = this.deps.clock.now();
    const rows = this.candidates(now - RECOVERY_WINDOW_MS, now - RECOVERY_MIN_AGE_MS, RECOVERY_BATCH);
    let recovered = 0;
    for (const row of rows) {
      if (this.stopped) break;
      const result = await this.ensure(row.chatJid, row.messageId);
      if (result.status === "ok") recovered += 1;
    }
    if (rows.length > 0)
      this.deps.logger.info(
        { event: "voice_recovery_sweep", tried: rows.length, recovered },
        "voice transcript recovery sweep",
      );
    return { tried: rows.length, recovered };
  }

  /**
   * Turn: before the prompt, tries the owner's recent voice notes (within `windowMs`) that still deserve an attempt,
   * with a total deadline. Whatever fails stays in the block with the tool hint.
   */
  async fillRecent(windowMs: number, signal?: AbortSignal): Promise<number> {
    if (!this.deps.audio || this.deps.codeRequestPending?.() === true) return 0;
    const now = this.deps.clock.now();
    const rows = this.candidates(now - windowMs, now, TURN_FILL_MAX);
    if (rows.length === 0) return 0;
    const deadline = new AbortController();
    const cancel = this.deps.clock.setTimer(() => deadline.abort(), TURN_FILL_DEADLINE_MS);
    const onAbort = () => deadline.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    let recovered = 0;
    try {
      for (const row of rows) {
        if (deadline.signal.aborted) break;
        const result = await this.ensure(row.chatJid, row.messageId, {
          signal: deadline.signal,
          timeoutMs: TURN_FILL_DEADLINE_MS,
        });
        if (result.status === "ok") recovered += 1;
      }
    } finally {
      cancel();
      signal?.removeEventListener("abort", onAbort);
    }
    return recovered;
  }

  /** Sweep at startup (in the background) and every 15 minutes. */
  start(): void {
    if (this.stopped || this.cancelTimer) return;
    const tick = () => {
      this.cancelTimer = null;
      if (this.stopped) return;
      void this.sweep()
        .catch((error) => this.deps.logger.warn({ err: errorText(error) }, "voice recovery sweep failed"))
        .finally(() => {
          if (!this.stopped) this.cancelTimer = this.deps.clock.setTimer(tick, RECOVERY_INTERVAL_MS);
        });
    };
    this.cancelTimer = this.deps.clock.setTimer(tick, 0);
  }

  stop(): void {
    this.stopped = true;
    this.cancelTimer?.();
    this.cancelTimer = null;
    for (const controller of this.controllers) controller.abort();
    this.controllers.clear();
  }
}
