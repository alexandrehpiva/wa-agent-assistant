import type { SelfChatMessage } from "../contracts/domain.js";
import { type ClassifierInput, ClassifierMode, type ClassifierOutput } from "../contracts/ports.js";
import { applyClassification } from "./apply.js";
import { buildClassifierInput } from "./build-input.js";
import { isInvalidOutput } from "./rejection.js";
import type { IngestContext } from "./types.js";
import { abortable } from "./wait.js";

/** Times the same batch may come back unusable before it is split (or, alone, filed without a subject). */
export const MAX_REJECTIONS = 3;
const NOTE_MAX_CHARS = 300;

export interface BatchOutcome {
  /** Seqs filed without a subject because the classifier kept rejecting them alone. */
  skipped: number[];
  /** Why the last rejection happened (error message; paths and codes only, never message text). */
  reason: string | null;
}

const NOTHING_SKIPPED: BatchOutcome = { skipped: [], reason: null };

export async function classifyWithRetries(
  ctx: IngestContext,
  input: ClassifierInput,
  signal: AbortSignal,
): Promise<{ output: ClassifierOutput } | { reason: string }> {
  let reason = "";
  for (let attempt = 1; attempt <= MAX_REJECTIONS; attempt += 1) {
    try {
      return { output: await abortable(ctx.classifier.classify(input), signal) };
    } catch (error) {
      // Unavailability (daemon, command, timeout) is not the batch's fault: it goes up and nothing is skipped.
      if (!isInvalidOutput(error)) throw error;
      reason = error instanceof Error ? error.message : "unusable answer";
      ctx.logger.warn("classifier answer rejected", { attempt, messages: input.messages.length, reason });
    }
  }
  return { reason };
}

async function build(
  ctx: IngestContext,
  messages: SelfChatMessage[],
  signal: AbortSignal,
): Promise<ClassifierInput> {
  return abortable(
    buildClassifierInput({
      mode: ClassifierMode.Batch,
      language: ctx.config.language,
      messages,
      repos: ctx.repos,
      daemon: ctx.daemon,
      now: ctx.clock(),
    }),
    signal,
  );
}

/**
 * Classifies one batch and applies the answer. A batch the classifier keeps answering badly is split in halves and
 * each half is tried again; a single message that is rejected `MAX_REJECTIONS` times is filed without a subject.
 * Any other failure throws, and the caller leaves the cursor where it was.
 */
export async function classifyAndApply(
  ctx: IngestContext,
  messages: SelfChatMessage[],
  signal: AbortSignal,
): Promise<BatchOutcome> {
  const input = await build(ctx, messages, signal);
  const attempt = await classifyWithRetries(ctx, input, signal);
  const deps = {
    repos: ctx.repos,
    writer: ctx.writer,
    bus: ctx.bus,
    language: ctx.config.language,
    clock: ctx.clock,
    warn: (message: string, fields?: Record<string, unknown>) => ctx.logger.warn(message, fields),
  };
  if ("output" in attempt) {
    const result = await applyClassification(deps, input, attempt.output);
    ctx.logger.info("ingest batch applied", { ...result, messages: messages.length });
    return NOTHING_SKIPPED;
  }
  const only = messages[0];
  if (messages.length === 1 && only !== undefined) {
    await applyClassification(deps, input, {
      newSubjects: [],
      items: [],
      pendingChanges: [],
      statusUpdates: [],
    });
    ctx.logger.warn("ingest filed a message without subject", { seq: only.seq, reason: attempt.reason });
    return { skipped: [only.seq], reason: attempt.reason };
  }
  const middle = Math.ceil(messages.length / 2);
  const first = await classifyAndApply(ctx, messages.slice(0, middle), signal);
  const second = await classifyAndApply(ctx, messages.slice(middle), signal);
  return { skipped: [...first.skipped, ...second.skipped], reason: second.reason ?? first.reason };
}

/** What `lastError` says after messages were skipped: seqs and the reason, no text. */
export function skipNote(outcome: BatchOutcome): string | null {
  if (outcome.skipped.length === 0) return null;
  const text = `The classifier rejected ${outcome.skipped.length} message(s) (seq ${outcome.skipped.join(", ")}) ${MAX_REJECTIONS} times; they were filed without a subject. ${outcome.reason ?? ""}`;
  return text.trim().slice(0, NOTE_MAX_CHARS);
}

/** Saves the cursor after a batch was applied and tells the panel. A skip note, if any, becomes `lastError`. */
export async function saveProgress(ctx: IngestContext, lastSeq: number, note: string | null): Promise<void> {
  await ctx.repos.ingest.save({
    lastSeq,
    lastBatchAt: ctx.clock(),
    lastError: note,
    lastErrorAt: note === null ? null : ctx.clock(),
  });
  ctx.bus.publish({ type: "ingest" });
}
