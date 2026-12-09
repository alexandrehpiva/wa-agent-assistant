/**
 * Deterministic sanitizer for text that goes out to the owner (last line of defense: no robot emoji, French or
 * curly quotes, em dash, single-character ellipsis or invisible characters).
 * Idempotent. Code spans (triple-backtick fences and inline code) and URLs pass through intact, except for
 * bidirectional controls and tag characters, which are ALWAYS removed (even inside code): they change what the
 * owner reads without showing up.
 */

/** Protected spans: fenced block, inline code and URL. */
const PROTECTED = /```[\s\S]*?```|`[^`\n]+`|https?:\/\/[^\s<>"']+/g;

/** Always removed: bidirectional controls and tag characters (they also form hidden flags). */
const ALWAYS_STRIP = /[\u200E\u200F\u202A-\u202E\u2066-\u2069\u{e0000}-\u{e007f}]/gu;

const ROBOT = /\u{1f916}\s?/gu;

/** Invisible characters with no legitimate use in text: zero width, word joiner, BOM, soft hyphen. */
const INVISIBLE = /[\u200B\u200C\u2060\uFEFF\u00AD]/g;

/** Text variation selectors (FE00 to FE0E): never useful here. */
const TEXT_VARIATION = /[\uFE00-\uFE0E]/g;

/** Stray ZWJ: only kept between two emoji (a valid sequence, such as family or profession). */
const STRAY_ZWJ = /(?<!\p{Extended_Pictographic}\uFE0F?)\u200D|\u200D(?!\p{Extended_Pictographic})/gu;

/** Stray FE0F: only kept after a pictograph or the base of a keycap (digit, # or * before U+20E3). */
const STRAY_VS16 = /(?<![\p{Extended_Pictographic}])(?<![0-9#*](?=\uFE0F\u20E3))\uFE0F/gu;

function stripAlways(text: string): string {
  return text.replace(ALWAYS_STRIP, "");
}

function sanitizeProse(text: string): string {
  return (
    text
      .replace(ROBOT, "")
      .replace(INVISIBLE, "")
      .replace(TEXT_VARIATION, "")
      .replace(STRAY_ZWJ, "")
      .replace(STRAY_VS16, "")
      .replace(/[\u202F\u00A0]/g, " ")
      // French and curly double quotes become straight quotes; single ones become a straight apostrophe
      .replace(/[«»“”„‟‹›]/g, '"')
      .replace(/[‘’‚‛]/g, "'")
      .replace(/…/g, "...")
      // an em or en dash between two words (letters) becomes a comma; anywhere else (time ranges, prices,
      // numbers) it becomes just a hyphen, without changing the spacing or the meaning
      .replace(/(?<=[\p{L}"'.!?)])\s+[\u2014\u2013]\s+(?=[\p{L}"'(])/gu, ", ")
      .replace(/[\u2014\u2013]/g, "-")
  );
}

export function sanitizeOutboundText(text: string): string {
  const clean = stripAlways(text);
  let out = "";
  let last = 0;
  for (const match of clean.matchAll(PROTECTED)) {
    const start = match.index ?? 0;
    out += sanitizeProse(clean.slice(last, start)) + match[0];
    last = start + match[0].length;
  }
  return out + sanitizeProse(clean.slice(last));
}
