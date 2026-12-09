/**
 * Final model answer with nothing the owner can read: empty, only whitespace or only markup (such as a lone `<br>`
 * written after a tool call and sent to the owner). It is a structural fact about the text (tags and invisible
 * characters are not words); it does not interpret natural language.
 */

/** HTML or XML tag written as text: opening, closing or self-closing. */
const MARKUP_TAG = /<\/?[a-z][a-z0-9:-]*(?:\s[^<>]*)?\/?>/gi;

/** Whitespace, line breaks and invisibles (zero width, word joiner, BOM, soft hyphen). */
const BLANK = /[\s\u200B-\u200D\u2060\uFEFF\u00AD]/g;

/** `true` when, with tags and whitespace removed, no character is left. */
export function isBlankReply(text: string): boolean {
  return text.replace(MARKUP_TAG, "").replace(BLANK, "") === "";
}
