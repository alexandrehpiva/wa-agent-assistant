import type { SelfChatMessage } from "../contracts/domain.js";
import type { DaemonStatus, IngestState } from "../contracts/ports.js";
import { classifyAndApply, saveProgress, skipNote } from "./process-batch.js";
import type { IngestContext } from "./types.js";
import { abortable } from "./wait.js";

const PAGE_SIZE = 100;
const HOUR_MS = 3_600_000;

/** Reads the self chat backwards, newest first, until the window or the cap is covered. Returns oldest first. */
async function readWindow(
  ctx: IngestContext,
  selfChat: string,
  signal: AbortSignal,
): Promise<SelfChatMessage[]> {
  const cutoff = ctx.clock() - ctx.config.backfillHours * HOUR_MS;
  const found = new Map<number, SelfChatMessage>();
  let before: number | undefined;
  while (found.size < ctx.config.backfillMax) {
    const page = await abortable(ctx.daemon.listSelfChat({ selfChat, before, limit: PAGE_SIZE }), signal);
    let fresh = 0;
    for (const message of page) {
      if (!found.has(message.seq)) {
        found.set(message.seq, message);
        fresh += 1;
      }
    }
    const oldest = page.reduce((min, message) => Math.min(min, message.at), Number.POSITIVE_INFINITY);
    if (fresh === 0 || page.length < PAGE_SIZE || oldest < cutoff) break;
    // One millisecond over the oldest, so messages sharing that instant are not skipped (they are deduplicated).
    before = oldest + 1;
  }
  return [...found.values()]
    .filter((message) => message.at >= cutoff)
    .sort((a, b) => a.seq - b.seq)
    .slice(-ctx.config.backfillMax);
}

/**
 * First run: classifies the recent history in batches, oldest first. The cursor moves after each batch, so a
 * restart in the middle resumes after the last applied batch. `backfilled` becomes true only at the end.
 */
export async function backfill(
  ctx: IngestContext,
  selfChat: string,
  status: DaemonStatus,
  state: IngestState,
  signal: AbortSignal,
): Promise<boolean> {
  const done = state.lastSeq ?? -1;
  const pending = (await readWindow(ctx, selfChat, signal)).filter((message) => message.seq > done);
  let lastSeq = state.lastSeq;
  let noted = false;
  for (let from = 0; from < pending.length; from += ctx.config.batchSize) {
    const batch = pending.slice(from, from + ctx.config.batchSize);
    const note = skipNote(await classifyAndApply(ctx, batch, signal));
    noted = noted || note !== null;
    lastSeq = batch[batch.length - 1]?.seq ?? lastSeq;
    if (lastSeq !== null) await saveProgress(ctx, lastSeq, note);
  }
  await ctx.repos.ingest.save({ backfilled: true, lastSeq: lastSeq ?? status.latestSeq ?? 0 });
  ctx.bus.publish({ type: "ingest" });
  ctx.logger.info("ingest backfill finished", { messages: pending.length });
  return noted;
}
