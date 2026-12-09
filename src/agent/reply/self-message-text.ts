/**
 * The text an own-chat message shows to the owner, to be spoken (`wa_speak` with `messageId`).
 *
 * Everything comes from the daemon's database, never from the model: the stored text (message or caption) or, for a
 * voice note without text, the stored transcript (`voice_transcripts.used_text`). When the quoted message is one part
 * of an assistant reply that `splitReply` divided (` (i/n)` marker at the end), the parts of the same reply are
 * joined: same run and `reply` purpose in the outbound ledger, same total `n`, in the order of index `i`. The order
 * comes from the marker and not only from `created_at`, because all parts are registered at the same instant (before
 * the first send). A run may have sent more than one split reply with the same total: for each index the registered
 * part closest to the quoted one wins.
 */
import type {
  OutboundEntry,
  OutboundLookup,
  SelfMessageTextReader,
  SelfMessageTextResult,
} from "../../core/agent-ports.js";
import type { Message } from "../../core/types.js";
import { partMarkerOf, stripPartMarker } from "./part-marker.js";

/** Daemon sources, injected (the module opens no database). */
export interface SelfMessageTextSources {
  /** JID of the own chat, or `null` while the account is unknown. */
  selfJid(): string | null;
  /** Stored message (`db.sqlite`), or `null`. */
  message(chatJid: string, id: string): Message | null | Promise<Message | null>;
  outbound: Pick<OutboundLookup, "get" | "listByRun">;
  /** Transcript that applied to the voice note, or `null`. */
  voiceText(chatJid: string, id: string): string | null;
}

/** Text the message shows: text/caption, or the transcript of a voice note without text. */
function shownText(
  message: Message,
  voiceText: (chatJid: string, id: string) => string | null,
): { text: string; source: "text" | "transcript" } | null {
  const typed = (message.text ?? "").trim();
  if (typed !== "") return { text: typed, source: "text" };
  if (message.kind === "voice" || message.kind === "audio") {
    const spoken = (voiceText(message.chatJid, message.id) ?? "").trim();
    if (spoken !== "") return { text: spoken, source: "transcript" };
  }
  return null;
}

export function createSelfMessageTextReader(src: SelfMessageTextSources): SelfMessageTextReader {
  const load = async (chatJid: string, id: string): Promise<Message | null> => {
    try {
      const found = await src.message(chatJid, id);
      if (!found || found.deleted || found.chatJid !== chatJid) return null;
      return found;
    } catch {
      return null;
    }
  };

  /** Parts of the same split reply, in index order; `null` when there is nothing to join. */
  const joinParts = async (
    self: string,
    quoted: Message,
    quotedText: string,
    out: OutboundEntry,
  ): Promise<{ text: string; messageIds: string[] } | null> => {
    const marker = partMarkerOf(quotedText);
    if (!marker || out.runId === null) return null;
    const best = new Map<number, { id: string; text: string; distance: number }>();
    best.set(marker.index, { id: quoted.id, text: stripPartMarker(quotedText), distance: -1 });
    for (const sibling of src.outbound.listByRun(self, out.runId, "reply")) {
      if (sibling.messageId === quoted.id) continue;
      const message = await load(self, sibling.messageId);
      const text = (message?.text ?? "").trim();
      const mark = partMarkerOf(text);
      if (!mark || mark.total !== marker.total) continue;
      const distance = Math.abs(sibling.createdAt - out.createdAt);
      const current = best.get(mark.index);
      if (current && current.distance <= distance) continue;
      best.set(mark.index, { id: sibling.messageId, text: stripPartMarker(text), distance });
    }
    const parts = [...best.entries()].sort(([a], [b]) => a - b).map(([, part]) => part);
    if (parts.length < 2) return null;
    return { text: parts.map((p) => p.text).join("\n\n"), messageIds: parts.map((p) => p.id) };
  };

  return {
    async read(input): Promise<SelfMessageTextResult> {
      const self = src.selfJid();
      if (self === null) return { ok: false, reason: "not_connected" };
      if (input.chatJid !== undefined && input.chatJid !== self)
        return { ok: false, reason: "not_self_chat" };
      const quoted = await load(self, input.messageId);
      if (!quoted) return { ok: false, reason: "not_found" };
      const shown = shownText(quoted, src.voiceText);
      if (!shown) return { ok: false, reason: "empty_text" };
      const out = src.outbound.get(self, quoted.id);
      const isReply = out !== null && out.purpose === "reply";
      if (isReply && input.wholeReply !== false) {
        const joined = await joinParts(self, quoted, shown.text, out);
        if (joined) return { ok: true, ...joined, source: shown.source, joinedParts: true };
      }
      const text = isReply ? stripPartMarker(shown.text) : shown.text;
      if (text === "") return { ok: false, reason: "empty_text" };
      return { ok: true, text, messageIds: [quoted.id], source: shown.source, joinedParts: false };
    },
  };
}
