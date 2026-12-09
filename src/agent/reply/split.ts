/**
 * Splits long replies into parts for the own chat (3000 characters per part, at most 6 parts, breaking at a
 * paragraph/line boundary, not cutting a code block when avoidable, `(i/n)` marker).
 *
 * Pure function: it knows nothing about a bot prefix or sending. The budget of each part already discounts the
 * prefix and the marker, so the final part sent never exceeds `maxPartChars`.
 */

export interface SplitOptions {
  /** Limit of the full part (prefix + body + marker). Default 3000. */
  maxPartChars?: number;
  /** Maximum number of parts. Default 6. */
  maxParts?: number;
  /** Prefix the sender will put on each part (counts against the budget). */
  prefix?: string;
}

import { t } from "../../i18n/index.js";

export const DEFAULT_MAX_PART_CHARS = 3000;
export const DEFAULT_MAX_PARTS = 6;

/** Text of the notice when the content exceeds `maxParts`. */
export function truncationNotice(remainingChars: number): string {
  return t("agentChat.split.truncated", { remaining: remainingChars });
}

/** ` (i/n)` marker appended to the end of each part when there is more than one. */
export function partMarker(index: number, total: number): string {
  return ` (${index}/${total})`;
}

const FENCE_MARK = "```";
/** Slack to close and reopen a code block cut in the middle (``` + language + line breaks). */
const FENCE_RESERVE = 24;

function countFences(text: string): number {
  let n = 0;
  for (let i = text.indexOf(FENCE_MARK); i !== -1; i = text.indexOf(FENCE_MARK, i + 3)) n++;
  return n;
}

/** Language of the last open block in `text` (`ts` in "```ts"), or "". */
function openFenceInfo(text: string): string {
  const at = text.lastIndexOf(FENCE_MARK);
  const rest = text.slice(at + 3);
  const nl = rest.indexOf("\n");
  return (nl === -1 ? rest : rest.slice(0, nl)).trim();
}

/** Best cut point in `text` within `limit`: paragraph, line, space, and finally a hard cut. */
function findCut(text: string, limit: number): number {
  if (text.length <= limit) return text.length;
  const window = text.slice(0, limit);
  const floor = Math.floor(limit * 0.4);
  for (const sep of ["\n\n", "\n", " "]) {
    const at = window.lastIndexOf(sep);
    if (at >= floor) return at + sep.length;
  }
  // Hard cut: never splits a UTF-16 surrogate pair.
  const code = window.charCodeAt(limit - 1);
  return code >= 0xd800 && code <= 0xdbff ? limit - 1 : limit;
}

interface Chunk {
  text: string;
  /** Offset in the original text right after the consumed span. */
  end: number;
}

/** Breaks `text` into pieces of at most `budget`, handling cut code blocks. */
function chunk(text: string, budget: number): Chunk[] {
  const out: Chunk[] = [];
  let offset = 0;
  let rest = text;
  let carryFence: string | null = null;
  while (rest.length > 0) {
    const prefix: string = carryFence === null ? "" : `${FENCE_MARK}${carryFence}\n`;
    const limit = budget - prefix.length - FENCE_RESERVE;
    let cut = findCut(rest, Math.max(limit, 1));
    let piece = rest.slice(0, cut);
    let closes = false;
    if (cut < rest.length) {
      const fences = countFences(prefix) + countFences(piece);
      if (fences % 2 === 1) {
        // It would cut inside a block: prefer backing up to before the opening if useful content remains.
        const open = piece.lastIndexOf(FENCE_MARK);
        if (open >= Math.floor(limit * 0.4) && carryFence === null) {
          cut = open;
          piece = rest.slice(0, cut);
        } else {
          closes = true;
        }
      }
    }
    const lang = closes ? openFenceInfoWithCarry(prefix, piece) : "";
    const body = `${prefix}${piece}`.replace(/\s+$/, "");
    const skipped = rest.slice(cut).length - rest.slice(cut).replace(/^\n+/, "").length;
    offset += cut + skipped;
    if (body.length > 0) out.push({ text: closes ? `${body}\n${FENCE_MARK}` : body, end: offset });
    carryFence = closes ? lang : null;
    rest = rest.slice(cut + skipped);
  }
  return out;
}

function openFenceInfoWithCarry(prefix: string, piece: string): string {
  return openFenceInfo(`${prefix}${piece}`);
}

export interface SplitResult {
  /** Bodies already carrying the `(i/n)` marker (when there is more than one part) and without the bot prefix. */
  bodies: string[];
  /** Characters of the original text that did not fit (0 when nothing was cut). */
  truncatedChars: number;
}

/** Splits the text. Each body + prefix fits in `maxPartChars`. */
export function splitReply(text: string, options: SplitOptions = {}): SplitResult {
  const maxPartChars = options.maxPartChars ?? DEFAULT_MAX_PART_CHARS;
  const maxParts = options.maxParts ?? DEFAULT_MAX_PARTS;
  const prefixLen = (options.prefix ?? "").length;
  const markerLen = partMarker(maxParts, maxParts).length;
  const trimmed = text.trim();
  if (trimmed.length === 0) return { bodies: [], truncatedChars: 0 };

  // Common case: fits in one part, no marker.
  if (prefixLen + trimmed.length <= maxPartChars) return { bodies: [trimmed], truncatedChars: 0 };

  const budget = maxPartChars - prefixLen - markerLen;
  const all = chunk(trimmed, budget);
  let pieces = all.map((c) => c.text);
  let truncatedChars = 0;
  if (all.length > maxParts) {
    const kept = all.slice(0, maxParts - 1);
    const consumed = kept[kept.length - 1]?.end ?? 0;
    const tail = trimmed.slice(consumed);
    const noticeLen = truncationNotice(trimmed.length).length + 1;
    const lastChunk = chunk(tail, budget - noticeLen)[0];
    const last = lastChunk?.text ?? "";
    truncatedChars = trimmed.length - (consumed + (lastChunk?.end ?? 0));
    pieces = [...kept.map((c) => c.text), `${last}\n${truncationNotice(truncatedChars)}`];
  }
  const total = pieces.length;
  if (total === 1) return { bodies: pieces, truncatedChars };
  return { bodies: pieces.map((p, i) => `${p}${partMarker(i + 1, total)}`), truncatedChars };
}
