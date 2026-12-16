/**
 * What the owner quoted in a panel chat message, read from the chat's own store. It lives in `inbox` (next to the block
 * that renders it, `panel-quote-context.ts`) because only the inbox and the daemon use it; the assistant layer never does.
 */
import { CHAT_LIMITS, type ChatMessage, ChatRole } from "@wa-agent/contracts";

/** One link of what the owner quoted in the panel chat, as the daemon read it from the chat's own store. */
export interface PanelQuoteHop {
  id: string;
  /** 1 = a message the owner quoted; 2 = what that one quotes; and so on, down to `CHAT_LIMITS.quoteDepthMax`. */
  depth: number;
  available: boolean;
  author?: "owner" | "assistant" | "session";
  /** The owner's own text, or an assistant reply of a turn that read no third-party text. */
  trusted?: boolean;
  at?: number;
  text?: string;
  /** Set when the message has no text and carries files. */
  hasFiles?: boolean;
}

/**
 * What the owner quoted in the panel chat message(s) `ids`, read from `channel_messages` and nothing else: the quotes
 * of each message in the order he chose (`replyTos`), then what those quote, each message once, down to
 * `CHAT_LIMITS.quoteDepthMax` links and `CHAT_LIMITS.quoteCascadeMax` extra messages (the same limits as the prompt of
 * the chat). An assistant message with no turn is a session report or a daemon notice, so it is untrusted data; one of
 * a turn is trusted only when `turnTainted` says the turn read no third-party text (unknown counts as tainted).
 */
export function panelQuoteHops(
  ids: readonly string[],
  read: {
    message(id: string): ChatMessage | null;
    turnTainted(turnId: string): boolean | null;
  },
): PanelQuoteHop[] {
  const hops: PanelQuoteHop[] = [];
  const seen = new Set<string>(ids);
  const describe = (id: string, depth: number): PanelQuoteHop => {
    const found = read.message(id);
    if (!found) return { id, depth, available: false };
    const owner = found.role === ChatRole.Owner;
    const reply = found.role === ChatRole.Assistant && found.turnId !== null;
    return {
      id,
      depth,
      available: true,
      author: owner ? "owner" : reply ? "assistant" : "session",
      trusted: owner || (reply && read.turnTainted(found.turnId as string) === false),
      at: found.at,
      text: found.text,
      hasFiles: found.attachments.length > 0,
    };
  };
  let level: string[] = [];
  for (const id of ids) {
    for (const cited of read.message(id)?.replyTos ?? []) {
      if (seen.has(cited.id)) continue;
      seen.add(cited.id);
      hops.push(describe(cited.id, 1));
      level.push(cited.id);
    }
  }
  let extra = 0;
  for (let depth = 2; depth <= CHAT_LIMITS.quoteDepthMax && level.length > 0; depth += 1) {
    const next: string[] = [];
    for (const parent of level) {
      for (const cited of read.message(parent)?.replyTos ?? []) {
        if (seen.has(cited.id) || extra >= CHAT_LIMITS.quoteCascadeMax) continue;
        seen.add(cited.id);
        extra += 1;
        hops.push(describe(cited.id, depth));
        next.push(cited.id);
      }
    }
    level = next;
  }
  return hops;
}
