/**
 * Quote chain. When the owner replies by quoting a message, the turn gives the model the quoted message, the one IT
 * quotes, and so on: text as text, a voice note through its stored transcript, an image as an image the model sees.
 * Without this, quoting a photo of a dialog with "Can I allow this?" gave the assistant nothing to look at.
 *
 * Who wrote each hop is a structural fact from the daemon database, never from the text: in the self chat, a `fromMe`
 * message with no outbound-ledger record and an `agent_inbox` row accepted as speech is the OWNER's; an output
 * recorded as a reply is the ASSISTANT's (trusted only if the run that wrote it read no third parties); any other
 * recorded output is the DAEMON's (a notice that may carry session or tool text); forwarded or written by someone
 * else is a THIRD PARTY's. A hop that is neither the owner's nor a reply of a clean run is untrusted data and taints
 * the run, like the pending question and the history of tainted turns.
 *
 * Guards: depth (6), character and image budgets, cycle detection by id; a missing or unstored hop shows as
 * "not available" and the walk stops there.
 *
 * A message the daemon split into `(i/n)` parts (long transcript echo, long assistant reply) counts as one. If the
 * owner quotes only part `(2/2)` of an audio echo, the assistant would read only that half (without the session name,
 * which was in the other half) and open a new session. So: an echo whose voice note is recorded in the outbound
 * ledger leads the chain to the note (whole transcript, the session its turn touched, and what the note quotes);
 * other split parts are joined from the neighbours recorded in the same send, in marker order. An owner message
 * whose turn touched a session says which, so the model knows what subject it belongs to.
 */
import type { InboxRow } from "../../core/agent-ports.js";
import type { Message } from "../../core/types.js";
import { t } from "../../i18n/index.js";
import { formatLocal } from "../daemon-state.js";
import { neutralize } from "../prompt.js";
import { partMarkerOf, stripPartMarker } from "../reply/part-marker.js";
import type { OutboundInfo, OutboundSibling } from "./store.js";

/** Maximum number of hops the walk follows. */
export const QUOTE_CHAIN_MAX_DEPTH = 6;
/** Total chain text in the prompt (sum of the hops). */
export const QUOTE_CHAIN_MAX_CHARS = 24_000;
/** Text of one hop that enters whole; a longer one enters as a reference, never cut. */
export const QUOTE_HOP_MAX_CHARS = 8_000;
/** Chain images that go to the model (the turn's own images count separately). */
export const QUOTE_CHAIN_MAX_IMAGES = 3;
/**
 * Maximum distance between the records of the parts of one split message with no source note. All are recorded in the
 * same loop, before the first send; the slack covers the clock moving between one and the next.
 */
export const SPLIT_SIBLING_WINDOW_MS = 2_000;

export type HopAuthor = "owner" | "assistant" | "daemon" | "third_party" | "unknown";

/** Image of a hop, already downloaded by the daemon. */
export interface HopImage {
  path: string;
  mimetype: string | null;
}

export interface QuoteHop {
  id: string;
  /** 1 = the message the owner quoted; 2 = the one it quotes; ... */
  depth: number;
  status: "ok" | "not_available";
  author?: HopAuthor;
  /** Trusted: owner speech, the echo of his voice, or a reply from a run that read no third parties. */
  trusted?: boolean;
  at?: number;
  kind?: Message["kind"];
  /** Hop text (caption, message or transcript), not yet clipped. */
  text?: string | null;
  /** Voice note: the text comes from the stored transcript. */
  fromTranscript?: boolean;
  /** Voice note whose media WhatsApp no longer serves (no transcript possible). */
  mediaUnavailable?: boolean;
  image?: HopImage | null;
  /** Why the image was not attached: download failed, over budget, etc. */
  imageNote?: string;
  /** Assistant output: the target session the daemon recorded for it. */
  targetSession?: string | null;
  fileName?: string | null;
  /**
   * The hop is one part of a message the daemon split. `joined` = the hop text is already the whole message (parts
   * joined in order); otherwise it is only the quoted part (the echo whose voice note comes in the next hop).
   */
  split?: { index: number; total: number; joined: boolean; partsFound: number };
  /** Transcript echo: id of the owner's voice note it came from (the next hop). */
  echoOf?: string;
  /** Owner speech: the session the turn that handled it touched (a daemon fact), when it was exactly one. */
  handledIn?: { sessionId: string; name: string | null };
}

export interface QuoteChain {
  hops: QuoteHop[];
  /** Some hop is untrusted content (taints the run). */
  tainted: boolean;
  /** The walk stopped at a cycle, at the depth limit or at the budget. */
  stop: "end" | "not_available" | "cycle" | "depth" | "budget";
}

/** Daemon sources, injected (the module opens no database). */
export interface QuoteChainSources {
  selfJid: string;
  message(chatJid: string, id: string): Promise<Message | null>;
  outbound(chatJid: string, id: string): OutboundInfo | null;
  inboxRow(chatJid: string, id: string): InboxRow | null;
  /** Transcript that counted for the voice note (`voice_transcripts.used_text`). */
  voiceText(chatJid: string, id: string): string | null;
  /**
   * Voice note of the OWNER with no stored transcript: transcribes now (and stores it). `unavailable` = the media
   * expired on the WhatsApp server; `null` = not possible now. Absent = only the stored transcript is used.
   */
  ensureVoiceText?(chatJid: string, id: string): Promise<{ text: string } | { unavailable: true } | null>;
  /** Downloads (or finds already downloaded) the hop image; `null` when not possible. */
  downloadImage(chatJid: string, id: string): Promise<HopImage | null>;
  /**
   * Outputs recorded in the same send as this one (the other parts of a split message, and itself).
   * Absent = only the quoted part is used.
   */
  outboundSiblings?(chatJid: string, id: string, windowMs: number): OutboundSibling[];
  /** The only session a run touched, with the recorded name; `null` when none or more than one. */
  targetOfRun?(runId: string): { sessionId: string; name: string | null } | null;
}

/**
 * Joins the parts of a split message starting from the quoted part. For each index the recorded part closest to the
 * quoted one wins (one send can hold two split messages with the same total). `null` when there is nothing to join.
 */
async function joinSplitParts(
  chatJid: string,
  quoted: Message,
  quotedText: string,
  out: OutboundInfo,
  src: QuoteChainSources,
): Promise<{ text: string; index: number; total: number; partsFound: number } | null> {
  const marker = partMarkerOf(quotedText);
  if (!marker || !src.outboundSiblings) return null;
  const at = out.createdAt ?? 0;
  const best = new Map<number, { text: string; distance: number }>();
  best.set(marker.index, { text: stripPartMarker(quotedText), distance: -1 });
  for (const sibling of src.outboundSiblings(chatJid, quoted.id, SPLIT_SIBLING_WINDOW_MS)) {
    if (sibling.messageId === quoted.id) continue;
    let message: Message | null = null;
    try {
      message = await src.message(chatJid, sibling.messageId);
    } catch {
      message = null;
    }
    if (!message || message.deleted) continue;
    const text = (message.text ?? "").trim();
    const mark = partMarkerOf(text);
    if (!mark || mark.total !== marker.total) continue;
    const distance = Math.abs(sibling.createdAt - at);
    const current = best.get(mark.index);
    if (current && current.distance <= distance) continue;
    best.set(mark.index, { text: stripPartMarker(text), distance });
  }
  if (best.size < 2) return null;
  const parts = [...best.entries()].sort(([a], [b]) => a - b);
  const text = parts
    .map(([index, part]) =>
      index === marker.index
        ? t("agentChat.quoteChain.partOfMessageQuoted", { index, total: marker.total, text: part.text })
        : t("agentChat.quoteChain.partOfMessage", { index, total: marker.total, text: part.text }),
    )
    .join("\n");
  return { text, index: marker.index, total: marker.total, partsFound: parts.length };
}

/** `agent_inbox` reasons that say the message is NOT owner speech (even with `fromMe`). */
const NOT_OWNER_REASONS: ReadonlySet<string> = new Set(["daemon_sent", "signature_prefix", "forwarded"]);

function authorOf(
  message: Message,
  src: QuoteChainSources,
): { author: HopAuthor; trusted: boolean; out: OutboundInfo | null } {
  if (message.forwarded || !message.fromMe || message.chatJid !== src.selfJid)
    return { author: "third_party", trusted: false, out: null };
  const out = src.outbound(message.chatJid, message.id);
  if (out) {
    if (out.purpose === "reply") return { author: "assistant", trusted: out.runTainted === false, out };
    // The transcript echo is the owner's own speech returned by the daemon; other notices may carry session text.
    if (out.purpose === "transcript_echo") return { author: "daemon", trusted: true, out };
    return { author: "daemon", trusted: false, out };
  }
  const row = src.inboxRow(message.chatJid, message.id);
  if (!row) return { author: "unknown", trusted: false, out: null };
  if (row.reason !== null && NOT_OWNER_REASONS.has(row.reason))
    return { author: row.reason === "forwarded" ? "third_party" : "daemon", trusted: false, out: null };
  return { author: "owner", trusted: true, out: null };
}

function isImage(message: Message): boolean {
  return message.kind === "image" || message.kind === "sticker";
}

/**
 * Follows the chain from the quoted id. `inTurn` holds the ids of the turn's own messages (an image without a caption
 * merged into the next message): the hop is shown, but the image is not downloaded again or attached twice.
 */
export async function walkQuoteChain(
  chatJid: string,
  quotedId: string,
  src: QuoteChainSources,
  inTurn: ReadonlySet<string> = new Set(),
): Promise<QuoteChain> {
  const hops: QuoteHop[] = [];
  const seen = new Set<string>();
  let chars = 0;
  let images = 0;
  let tainted = false;
  let next: string | null = quotedId;
  let stop: QuoteChain["stop"] = "end";
  while (next !== null) {
    const id: string = next;
    if (seen.has(id)) {
      stop = "cycle";
      break;
    }
    if (hops.length >= QUOTE_CHAIN_MAX_DEPTH) {
      stop = "depth";
      break;
    }
    if (chars >= QUOTE_CHAIN_MAX_CHARS) {
      stop = "budget";
      break;
    }
    seen.add(id);
    const depth = hops.length + 1;
    let message: Message | null = null;
    try {
      message = await src.message(chatJid, id);
    } catch {
      message = null;
    }
    if (!message || message.deleted) {
      hops.push({ id, depth, status: "not_available" });
      stop = "not_available";
      break;
    }
    const who = authorOf(message, src);
    if (!who.trusted) tainted = true;
    const hop: QuoteHop = {
      id,
      depth,
      status: "ok",
      author: who.author,
      trusted: who.trusted,
      at: message.timestamp,
      kind: message.kind,
      text: message.text,
      ...(who.out ? { targetSession: who.out.targetSession } : {}),
      ...(message.media?.fileName ? { fileName: message.media.fileName } : {}),
    };
    if ((message.kind === "voice" || message.kind === "audio") && !(message.text ?? "").trim()) {
      let spoken = src.voiceText(chatJid, id);
      if (!spoken?.trim() && who.author === "owner" && src.ensureVoiceText) {
        const got = await src.ensureVoiceText(chatJid, id).catch(() => null);
        if (got && "text" in got) spoken = got.text;
        else if (got && "unavailable" in got) hop.mediaUnavailable = true;
      }
      if (spoken?.trim()) {
        hop.text = spoken;
        hop.fromTranscript = true;
      }
    }
    let following: string | null = message.quotedMessageId ?? null;
    const split = who.out ? partMarkerOf((message.text ?? "").trim()) : null;
    if (who.out?.purpose === "transcript_echo" && who.out.sourceMessageId) {
      // The echo leads to the voice note (whole transcript, the session of its turn, and what it quotes).
      hop.echoOf = who.out.sourceMessageId;
      following = who.out.sourceMessageId;
      if (split) {
        hop.text = stripPartMarker((message.text ?? "").trim());
        hop.split = { index: split.index, total: split.total, joined: false, partsFound: 1 };
      }
    } else if (who.out && split) {
      const joined = await joinSplitParts(chatJid, message, (message.text ?? "").trim(), who.out, src);
      if (joined) {
        hop.text = joined.text;
        hop.split = { index: joined.index, total: joined.total, joined: true, partsFound: joined.partsFound };
      } else {
        hop.split = { index: split.index, total: split.total, joined: false, partsFound: 1 };
      }
    }
    if (who.author === "owner" && src.targetOfRun) {
      const runId = src.inboxRow(chatJid, id)?.runId ?? null;
      const target = runId ? src.targetOfRun(runId) : null;
      if (target) hop.handledIn = target;
    }
    if (isImage(message) && !inTurn.has(id)) {
      if (images >= QUOTE_CHAIN_MAX_IMAGES) {
        hop.imageNote = t("agentChat.quoteChain.notAttachedTooManyImages");
      } else {
        let image: HopImage | null = null;
        try {
          image = await src.downloadImage(chatJid, id);
        } catch {
          image = null;
        }
        if (image) {
          hop.image = image;
          images += 1;
        } else {
          hop.imageNote = t("agentChat.quoteChain.notAttachedDownloadFailed");
        }
      }
    }
    chars += Math.min((hop.text ?? "").length, QUOTE_HOP_MAX_CHARS);
    hops.push(hop);
    next = following;
  }
  return { hops, tainted, stop };
}

function authorText(author: HopAuthor): string {
  switch (author) {
    case "owner":
      return t("agentChat.quoteChain.authorOwner");
    case "assistant":
      return t("agentChat.quoteChain.authorAssistant");
    case "daemon":
      return t("agentChat.quoteChain.authorDaemon");
    case "third_party":
      return t("agentChat.quoteChain.authorThirdParty");
    case "unknown":
      return t("agentChat.quoteChain.authorUnknown");
  }
}

/** A short label (a file name) cut at `max` characters; message texts are never cut, they become references. */
function clipHop(text: string, max: number): string {
  const chars = [...neutralize(text).replace(/\s+\n/g, "\n").trim()];
  return chars.length > max ? `${chars.slice(0, max - 3).join("")}...` : chars.join("");
}

function safeId(id: string): string {
  return id.replace(/[^A-Za-z0-9_:.-]/g, "");
}

/**
 * The turn's `<quoted_chain>` block. `imageLabel` returns the label of a hop's attached image ("image 2") or of the
 * turn's own image; `targetName` returns the name of a recorded target session.
 */
export function buildQuoteChainBlock(
  chain: QuoteChain,
  now: number,
  imageLabel: (hop: QuoteHop) => string | null,
  targetName: (sessionId: string) => string | null = () => null,
): string | null {
  if (chain.hops.length === 0) return null;
  const lines = ["<quoted_chain>", t("agentChat.quoteChain.preamble")];
  let budget = QUOTE_CHAIN_MAX_CHARS;
  for (const [position, hop] of chain.hops.entries()) {
    // The echo only hides its own text when the next hop is the voice note, read and with text. Without that (chain at
    // its limit, note deleted or without transcript), the echo text is the only copy of the words.
    const nextHop = chain.hops[position + 1];
    const noteHasWords =
      hop.echoOf !== undefined &&
      nextHop !== undefined &&
      nextHop.id === hop.echoOf &&
      nextHop.status === "ok" &&
      (nextHop.text ?? "").trim() !== "";
    if (hop.status === "not_available") {
      lines.push(t("agentChat.quoteChain.hopNotAvailable", { depth: hop.depth, id: safeId(hop.id) }));
      continue;
    }
    const author = hop.author ?? "unknown";
    const trust = hop.trusted
      ? t("agentChat.quoteChain.trustTrusted")
      : t("agentChat.quoteChain.trustUntrusted");
    const kind = hop.kind ?? t("agentChat.quoteChain.defaultKind");
    lines.push(
      hop.at !== undefined
        ? t("agentChat.quoteChain.hopHeaderTimed", {
            depth: hop.depth,
            id: safeId(hop.id),
            time: formatLocal(hop.at, now),
            author: authorText(author),
            trust,
            kind,
          })
        : t("agentChat.quoteChain.hopHeader", {
            depth: hop.depth,
            id: safeId(hop.id),
            author: authorText(author),
            trust,
            kind,
          }),
    );
    if (author === "assistant" && hop.targetSession) {
      const name = targetName(hop.targetSession);
      lines.push(
        name
          ? t("agentChat.quoteChain.targetSessionNamed", {
              name: name.replace(/[<>"]/g, " ").trim(),
              sessionId: hop.targetSession,
            })
          : t("agentChat.quoteChain.targetSessionUnnamed", { sessionId: hop.targetSession }),
      );
    }
    if (hop.echoOf) {
      lines.push(
        noteHasWords
          ? t(
              hop.split
                ? "agentChat.quoteChain.echoNoteHopWordsSplit"
                : "agentChat.quoteChain.echoNoteHopWords",
              { next: hop.depth + 1, id: safeId(hop.echoOf) },
            )
          : t("agentChat.quoteChain.echoNoteNoWords", { id: safeId(hop.echoOf) }),
      );
    }
    if (hop.split) {
      const { index, total } = hop.split;
      lines.push(
        hop.split.joined
          ? hop.split.partsFound === total
            ? t("agentChat.quoteChain.splitJoinedAll", { index, total })
            : t("agentChat.quoteChain.splitJoinedSome", { index, total, found: hop.split.partsFound })
          : hop.echoOf && noteHasWords
            ? t("agentChat.quoteChain.splitEchoWithNote", { index, total, next: hop.depth + 1 })
            : hop.echoOf
              ? t("agentChat.quoteChain.splitEchoNoNote", { index, total, id: safeId(hop.echoOf) })
              : t("agentChat.quoteChain.splitPlain", { index, total }),
      );
    }
    if (hop.handledIn) {
      const handledName = hop.handledIn.name;
      lines.push(
        handledName
          ? t("agentChat.quoteChain.handledInNamed", {
              name: handledName.replace(/[<>"]/g, " ").trim(),
              sessionId: safeId(hop.handledIn.sessionId),
            })
          : t("agentChat.quoteChain.handledInUnnamed", { sessionId: safeId(hop.handledIn.sessionId) }),
      );
    }
    const label = imageLabel(hop);
    if (label) lines.push(t("agentChat.quoteChain.imageAttached", { label }));
    else if (hop.imageNote) lines.push(`  image: ${hop.imageNote}`);
    if (hop.kind === "document" && hop.fileName) lines.push(`  document: ${clipHop(hop.fileName, 120)}`);
    // Whole echo of a note that comes in the next hop with text: the words appear there, only once.
    const text = noteHasWords && !hop.split ? "" : (hop.text ?? "").trim();
    if (text !== "") {
      const flat = neutralize(text).replace(/\s+\n/g, "\n").trim();
      const size = [...flat].length;
      const what = hop.fromTranscript
        ? t("agentChat.quoteChain.whatTranscript")
        : hop.kind === "image" || hop.kind === "video" || hop.kind === "document"
          ? t("agentChat.quoteChain.whatCaption")
          : t("agentChat.quoteChain.whatText");
      if (size <= Math.min(QUOTE_HOP_MAX_CHARS, budget)) {
        budget -= size;
        lines.push(`  ${what}: ${flat.replace(/\n/g, "\n    ")}`);
      } else {
        // Not cut: a model given a piece of a text tends to answer from the piece. The reference has no text at all.
        lines.push(t("agentChat.quoteChain.textReference", { what, chars: size, id: safeId(hop.id) }));
      }
    } else if (text === "" && (hop.kind === "voice" || hop.kind === "audio")) {
      lines.push(
        hop.mediaUnavailable
          ? t("agentChat.quoteChain.transcriptUnavailable")
          : t("agentChat.quoteChain.transcriptMissing", { id: safeId(hop.id) }),
      );
    }
  }
  if (chain.stop === "cycle") lines.push(t("agentChat.quoteChain.cycleStop"));
  if (chain.stop === "depth" || chain.stop === "budget") lines.push(t("agentChat.quoteChain.depthStop"));
  lines.push("</quoted_chain>");
  return lines.join("\n");
}
