/**
 * Text sent to the owner in their own chat that came from outside the daemon (vault, owner-channel provider): it is
 * untrusted, so it is reduced to one safe line before it enters any fixed message.
 */

/**
 * Owner line: a single line, no control characters, no double quotes and nothing WhatsApp would turn into a link.
 * Before the rules apply, the compatibility form (NFKC) replaces variants such as the full-width dot with the plain
 * character, and invisible formatting characters (direction overrides, zero width) are dropped: they would let
 * outside text reverse what follows it on screen or hide a link.
 */
export function safeLine(text: unknown, max: number): string {
  const raw = typeof text === "string" ? text : "";
  const clean = raw
    .normalize("NFKC")
    .replace(/\p{Cf}+/gu, "")
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/["“”]/g, "'")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\//giu, "")
    .replace(/\bwww\./giu, "www ")
    .replace(/([\p{L}\p{N}])[.。](?=[\p{L}\p{N}])/gu, "$1 . ")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}
