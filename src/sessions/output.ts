/**
 * Shaping of the output that leaves the module: all text coming from transcripts is untrusted data. Here it is
 * cleaned (control characters, envelope breakout) and wrapped in `<untrusted_session_content>` for the model.
 */

export const UNTRUSTED_TAG = "untrusted_session_content";

/** Strips control characters (keeps \n and \t) and neutralizes any envelope closing tag inside the text. */
export function sanitizeText(text: string): string {
  return text
    .replace(/\p{Cc}/gu, (c) => (c === "\n" || c === "\t" ? c : ""))
    .replace(new RegExp(`</?${UNTRUSTED_TAG}`, "gi"), (m) => m.replace("<", "‹"));
}

/** Single line, collapsed whitespace, limited by code points (for titles, prompts and excerpts). */
export function sanitizeInline(text: string, maxChars: number): string {
  const flat = sanitizeText(text).replace(/\s+/g, " ").trim();
  const chars = [...flat];
  return chars.length <= maxChars ? flat : `${chars.slice(0, maxChars - 1).join("")}…`;
}

/** Wraps the text in the untrusted-content envelope, with the origin as an attribute. */
export function wrapUntrusted(text: string, source: { sessionId: string }): string {
  return `<${UNTRUSTED_TAG} session="${source.sessionId}">\n${text}\n</${UNTRUSTED_TAG}>`;
}

/** Truncates by code points without splitting a surrogate pair. */
export function truncateChars(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  const chars = [...text];
  if (chars.length <= max) return { text, truncated: false };
  return { text: chars.slice(0, max).join(""), truncated: true };
}
