/**
 * The ` (i/n)` marker that `splitReply` puts at the end of each part when it splits a long message (WhatsApp size
 * limit). It is a structural check of a format the daemon itself wrote, never natural-language interpretation:
 * whoever joins the parts back (`wa_speak` of a reply, the quote chain) reads the order from here.
 */
const PART_MARKER = /\s*\((\d{1,3})\/(\d{1,3})\)\s*$/;

export interface PartMarker {
  /** Position of the part, starting at 1. */
  index: number;
  /** How many parts the message had. */
  total: number;
}

/** The marker at the end of the text, or `null` when the text is not part of a split message. */
export function partMarkerOf(text: string): PartMarker | null {
  const m = PART_MARKER.exec(text);
  if (!m) return null;
  const index = Number(m[1]);
  const total = Number(m[2]);
  if (total < 2 || index < 1 || index > total) return null;
  return { index, total };
}

/** The text without the trailing marker. */
export function stripPartMarker(text: string): string {
  return text.replace(PART_MARKER, "").trim();
}
