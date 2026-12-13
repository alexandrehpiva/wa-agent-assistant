import type { SelfChatMessage } from "../contracts/domain.js";
import type { IngestState } from "../contracts/ports.js";
import { classifyAndApply, saveProgress, skipNote } from "./process-batch.js";
import type { IngestContext } from "./types.js";
import { abortable } from "./wait.js";

/**
 * One round of the follower: long-polls the self chat from the saved cursor and keeps what arrives until the batch
 * is full or the debounce, counted from its first message, is over. The cursor is saved only after the batch was
 * classified and applied; a failure leaves it where it was, so the same messages come again.
 */
export async function followOnce(
  ctx: IngestContext,
  selfChat: string,
  startCursor: number,
  state: IngestState,
  signal: AbortSignal,
): Promise<boolean> {
  const { batchSize, debounceMs, pollTimeoutMs } = ctx.config;
  const batch: SelfChatMessage[] = [];
  let cursor = startCursor;
  let firstAt = 0;

  for (;;) {
    const timeoutMs =
      batch.length === 0
        ? pollTimeoutMs
        : Math.max(0, Math.min(pollTimeoutMs, debounceMs - (ctx.clock() - firstAt)));
    const answer = await abortable(
      ctx.daemon.waitSelfChat({ selfChat, sinceSeq: cursor, timeoutMs, limit: batchSize - batch.length }),
      signal,
    );
    const fresh = answer.items.filter((message) => message.seq > cursor);
    if (batch.length === 0 && fresh.length > 0) firstAt = ctx.clock();
    batch.push(...fresh);
    cursor = fresh.reduce((max, message) => Math.max(max, message.seq), Math.max(cursor, answer.cursor));

    if (batch.length === 0) {
      // Nothing eligible arrived; the daemon may still have moved its cursor past messages of other chats.
      if (cursor > startCursor) await ctx.repos.ingest.save({ lastSeq: cursor });
      return false;
    }
    if (batch.length >= batchSize || ctx.clock() - firstAt >= debounceMs) break;
  }

  const note = skipNote(await classifyAndApply(ctx, batch, signal));
  await saveProgress(ctx, cursor, note);
  if (state.lastError !== null) ctx.logger.info("ingest recovered");
  return note !== null;
}
