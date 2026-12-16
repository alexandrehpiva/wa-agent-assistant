/** Follows the owner's self chat, classifies new messages in batches and applies the result (ADR 0003). */
import { backfill } from "./backfill.js";
import { followOnce } from "./follow.js";
import { newReviewClock, type ReviewClock, reviewIfDue } from "./review.js";
import type { IngestContext, IngestDeps, IngestHandle } from "./types.js";
import { abortable, backoffDelay, StoppedError, sleep } from "./wait.js";

export type { IngestConfig, IngestDeps, IngestHandle, IngestLogger } from "./types.js";

const ERROR_MAX_CHARS = 300;

function describeError(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : "unknown error";
  return text.slice(0, ERROR_MAX_CHARS);
}

class WaitingForDaemonError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = "WaitingForDaemon";
  }
}

/** One round: checks the daemon, then backfills (first run) or follows the chat. Throws when it cannot go on. */
/** Returns true when the round left a note about skipped messages in `lastError`. */
async function cycle(ctx: IngestContext, signal: AbortSignal): Promise<boolean> {
  const status = await abortable(ctx.daemon.status(), signal);
  if (!status.reachable) throw new WaitingForDaemonError("The assistant daemon is not reachable");
  if (status.selfChat === null) throw new WaitingForDaemonError("The daemon does not know the self chat yet");
  const state = await ctx.repos.ingest.get();
  if (!state.backfilled) {
    return backfill(ctx, status.selfChat, status, state, signal);
  }
  return followOnce(ctx, status.selfChat, state.lastSeq ?? status.latestSeq ?? 0, state, signal);
}

async function recordError(ctx: IngestContext, error: unknown): Promise<void> {
  const message = describeError(error);
  ctx.logger.warn("ingest round failed", { error: message });
  try {
    await ctx.repos.ingest.save({ lastError: message, lastErrorAt: ctx.clock() });
    ctx.bus.publish({ type: "ingest" });
  } catch (saveError) {
    ctx.logger.error("ingest could not record its error", { error: describeError(saveError) });
  }
}

async function clearError(ctx: IngestContext): Promise<void> {
  await ctx.repos.ingest.save({ lastError: null, lastErrorAt: null });
  ctx.bus.publish({ type: "ingest" });
}

/** What a review round did: nothing, consulted the classifier, or failed (recorded, the ingestion goes on). */
type ReviewOutcome = "idle" | "reviewed" | "failed";

async function reviewRound(
  ctx: IngestContext,
  review: ReviewClock,
  signal: AbortSignal,
): Promise<ReviewOutcome> {
  try {
    return (await reviewIfDue(ctx, review, signal)) ? "reviewed" : "idle";
  } catch (error) {
    if (error instanceof StoppedError || signal.aborted) return "idle";
    await recordError(ctx, error);
    return "failed";
  }
}

async function run(ctx: IngestContext, signal: AbortSignal): Promise<void> {
  let failures = 0;
  let errorShown = false;
  const review = newReviewClock(ctx.clock());
  let reviewFailed = false;
  try {
    errorShown = (await ctx.repos.ingest.get()).lastError !== null;
  } catch {
    // The first round reads the state again and reports the failure through the normal retry path.
  }
  while (!signal.aborted) {
    const reviewed = await reviewRound(ctx, review, signal);
    if (reviewed === "failed") reviewFailed = true;
    else if (reviewed === "reviewed" && reviewFailed) {
      // A review that works again clears the error only a review left behind.
      reviewFailed = false;
      await clearError(ctx);
    }
    if (signal.aborted) return;
    try {
      const noted = await cycle(ctx, signal);
      failures = 0;
      if (noted) errorShown = false;
      else if (errorShown) {
        await clearError(ctx);
        errorShown = false;
      }
    } catch (error) {
      if (error instanceof StoppedError || signal.aborted) return;
      failures += 1;
      errorShown = true;
      await recordError(ctx, error);
      try {
        await sleep(backoffDelay(failures, ctx.config.retryBaseMs, ctx.config.retryMaxMs), signal);
      } catch {
        return;
      }
    }
  }
}

export function startIngest(deps: IngestDeps): IngestHandle {
  const ctx: IngestContext = { ...deps, clock: deps.clock ?? Date.now };
  const controller = new AbortController();
  const running = run(ctx, controller.signal).catch((error: unknown) => {
    ctx.logger.error("ingest stopped unexpectedly", { error: describeError(error) });
  });
  return {
    async stop() {
      controller.abort();
      await running;
    },
  };
}
