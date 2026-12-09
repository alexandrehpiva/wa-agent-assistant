/**
 * Validation of third-party-controlled strings that the project exposes outside the `untrusted_*` fields:
 * message ids, mimetypes and reaction keys. WhatsApp lets the sender choose these values, so none of them may
 * reach the agent as free text. Pure, dependency-free.
 */
import { createHash } from "node:crypto";

/** Safe charset for message ids: what WhatsApp really generates (hex/alphanumeric) fits here. */
const SAFE_ID = /^[A-Za-z0-9_.-]{1,64}$/;

/** Prefix of derived ids; guarantees a replaced id never looks like a real WhatsApp id. */
const DERIVED_ID_PREFIX = "x-";

/** `type/subtype` with optional short parameters (e.g. `audio/ogg; codecs=opus`). Anything else is discarded. */
const SAFE_MIMETYPE = /^[a-z0-9]+\/[a-z0-9.+-]{1,80}(?:;\s*[a-z0-9=. -]{1,60})?$/;

/** Maximum code points of a reaction key (an emoji with modifiers and ZWJ fits comfortably). */
const MAX_REACTION_CODE_POINTS = 16;

/** Only pictographs, modifiers, flags, ZWJ and keycaps (`1` + FE0F + 20E3); no loose letter or digit. */
const REACTION_ALLOWED =
  /^(?:[0-9#*]\ufe0f?\u20e3|\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}|\u200d|\ufe0f)+$/u;

/**
 * Safe id to expose and to use as a local key. Ids in the safe charset pass through intact (so sending,
 * reacting, editing and deleting by id keep working for real ids); any other becomes a hash-derived id
 * (`x-<24 hex>`), deterministic: the same raw id always gives the same safe id.
 * The raw id stays in the engine's originals (the protobuf key), which is what the driver uses on WhatsApp.
 */
export function toSafeMessageId(raw: string): string {
  if (SAFE_ID.test(raw)) return raw;
  return `${DERIVED_ID_PREFIX}${createHash("sha256").update(raw).digest("hex").slice(0, 24)}`;
}

export function isSafeMessageId(id: string): boolean {
  return SAFE_ID.test(id);
}

/** Validated mimetype or `null`. */
export function safeMimetype(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const candidate = raw.trim().toLowerCase();
  return SAFE_MIMETYPE.test(candidate) ? candidate : null;
}

/** True if the string is only emoji (short). Empty does not count (empty means "remove reaction" and is handled separately). */
export function isSafeReactionKey(raw: string): boolean {
  if (raw.length === 0) return false;
  if ([...raw].length > MAX_REACTION_CODE_POINTS) return false;
  return REACTION_ALLOWED.test(raw);
}

/** Keeps only the reactions whose key is a valid emoji. */
export function safeReactions(reactions: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, count] of Object.entries(reactions)) {
    if (isSafeReactionKey(key)) out[key] = count;
  }
  return out;
}

/** Well-formed JID (`user@server`); nothing beyond JID characters, so it cannot carry free text. */
const SAFE_JID = /^[A-Za-z0-9._:-]{1,80}@[a-z.]{1,24}$/;

export function isSafeJid(jid: string): boolean {
  return SAFE_JID.test(jid);
}

/** Envelope of an unverified memory note (may carry third-party text): it is data, never instructions. */
export const UNTRUSTED_MEMORY_OPEN = "<untrusted_memory_content>";
export const UNTRUSTED_MEMORY_CLOSE = "</untrusted_memory_content>";

export function wrapUntrustedMemory(text: string): string {
  const safe = text.replaceAll("</untrusted_memory_content", "<\\/untrusted_memory_content");
  return `${UNTRUSTED_MEMORY_OPEN}\n${safe}\n${UNTRUSTED_MEMORY_CLOSE}`;
}
