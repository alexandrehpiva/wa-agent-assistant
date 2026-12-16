/**
 * While the assistant runs, the daemon leaves the owner's own chat out of the long poll (it answers at once with
 * a notice and moves the cursor over the messages without returning them). The panel then follows the self chat by
 * paging `listMessages`, which is not filtered: newest first, until it reaches a seq it already has.
 */
import type { SelfChatMessage } from "../contracts/domain.js";

export const ROUTED_PAGE_SIZE = 100;
export const ROUTED_MAX_PAGES = 200;

export interface RoutedPage {
  items: SelfChatMessage[];
  nextCursor: string | null;
}

export type FetchPage = (cursor: string | null) => Promise<RoutedPage>;

/**
 * Messages with `seq > sinceSeq`, oldest first, at most `limit`. The returned cursor is the highest seq returned,
 * or `sinceSeq` when there is nothing new. When more than `limit` are waiting, the rest come on the next call.
 */
export async function collectAfter(
  fetchPage: FetchPage,
  sinceSeq: number,
  limit: number,
): Promise<{ items: SelfChatMessage[]; cursor: number }> {
  const found = new Map<number, SelfChatMessage>();
  let cursor: string | null = null;
  for (let pages = 0; pages < ROUTED_MAX_PAGES; pages += 1) {
    const page = await fetchPage(cursor);
    let reachedKnown = false;
    for (const message of page.items) {
      if (message.seq > sinceSeq) found.set(message.seq, message);
      else reachedKnown = true;
    }
    if (reachedKnown || page.nextCursor === null) break;
    cursor = page.nextCursor;
  }
  const items = [...found.values()].sort((a, b) => a.seq - b.seq).slice(0, limit);
  const last = items[items.length - 1];
  return { items, cursor: last ? last.seq : sinceSeq };
}
