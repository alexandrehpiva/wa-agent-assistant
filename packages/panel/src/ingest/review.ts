/**
 * Periodic review of the open pending items (mode `review`): no new messages, the classifier looks again at every
 * open item against the recent events and may close, reopen or retitle. It runs every `reviewIntervalMs`, and also
 * after `reviewIdleMs` without messages when a batch came in since the last review.
 */
import { ClassifierMode } from "../contracts/ports.js";
import { applyClassification } from "./apply.js";
import { buildClassifierInput } from "./build-input.js";
import { classifyWithRetries } from "./process-batch.js";
import type { IngestContext } from "./types.js";
import { abortable } from "./wait.js";

/** What the scheduler remembers between rounds (in memory: a restart simply reviews again when idle). */
export interface ReviewClock {
  lastReviewAt: number;
  /** `lastBatchAt` of the newest batch already covered by a review. */
  reviewedBatchAt: number;
}

export function newReviewClock(now: number): ReviewClock {
  return { lastReviewAt: now, reviewedBatchAt: 0 };
}

export function isReviewDue(
  clock: ReviewClock,
  config: { reviewIntervalMs: number; reviewIdleMs: number },
  lastBatchAt: number | null,
  now: number,
): boolean {
  if (now - clock.lastReviewAt >= config.reviewIntervalMs) return true;
  const newBatch = lastBatchAt !== null && lastBatchAt > clock.reviewedBatchAt;
  return newBatch && now - (lastBatchAt ?? now) >= config.reviewIdleMs;
}

export class ReviewRejectedError extends Error {
  constructor(reason: string) {
    super(`The classifier kept rejecting the review: ${reason}`);
    this.name = "ReviewRejected";
  }
}

/** Runs one review. Returns false, without calling the classifier, when no pending item is open. */
export async function runReview(ctx: IngestContext, signal: AbortSignal): Promise<boolean> {
  const input = await abortable(
    buildClassifierInput({
      mode: ClassifierMode.Review,
      language: ctx.config.language,
      messages: [],
      repos: ctx.repos,
      daemon: ctx.daemon,
      now: ctx.clock(),
    }),
    signal,
  );
  if (input.openPendings.length === 0) return false;
  const attempt = await classifyWithRetries(ctx, input, signal);
  if (!("output" in attempt)) throw new ReviewRejectedError(attempt.reason);
  const deps = {
    repos: ctx.repos,
    writer: ctx.writer,
    bus: ctx.bus,
    language: ctx.config.language,
    clock: ctx.clock,
  };
  const result = await applyClassification(deps, input, attempt.output);
  ctx.logger.info("ingest review applied", { ...result, openPendings: input.openPendings.length });
  return true;
}

/**
 * Runs a review when one is due. The schedule moves on before the call, so a failing review waits for the next
 * interval instead of being retried in a tight loop; the failure is thrown for the caller to record. Returns true
 * when the classifier was consulted.
 */
export async function reviewIfDue(
  ctx: IngestContext,
  clock: ReviewClock,
  signal: AbortSignal,
): Promise<boolean> {
  const state = await abortable(ctx.repos.ingest.get(), signal);
  const now = ctx.clock();
  if (!isReviewDue(clock, ctx.config, state.lastBatchAt, now)) return false;
  clock.lastReviewAt = now;
  clock.reviewedBatchAt = state.lastBatchAt ?? clock.reviewedBatchAt;
  return runReview(ctx, signal);
}
