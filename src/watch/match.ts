/**
 * What opens a burst, decided by the daemon without a model: a keyword and a mention of the owner in a group.
 *
 * What the library actually delivers: Baileys provides `contextInfo.mentionedJid` (list of mentioned JIDs) and
 * `contextInfo.participant`/`stanzaId` (author and id of the quoted message). The daemon stores only the quoted id
 * (`quotedMessageId`); the mentioned list is not stored (a text-only message stores only the key in
 * `raw_messages`). So a mention is recognized from the TEXT: WhatsApp puts in the body "@" followed by the numeric
 * part of the mentioned JID (the phone number, or the LID in groups addressed by LID), and the name written by hand
 * ("Ali, take a look"). A reply to one of the owner's messages is recognized by the quoted id, looked up in the
 * local database.
 */

export interface OwnerIdentity {
  /** Numeric parts of the owner's JIDs: phone number and, when the daemon knows it, the LID. */
  ids: string[];
  /** Names the owner is called (the account's and those chosen in the watch). */
  names: string[];
}

export function fold(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036F]/g, "")
    .replace(/\s+/g, " ");
}

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The word or phrase appears whole (no accents, no case): "deadline" matches "Deadline?" but not "deadlines". */
export function containsTerm(text: string, term: string): boolean {
  const t = fold(term).trim();
  if (t === "") return false;
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(t)}($|[^\\p{L}\\p{N}])`, "u").test(fold(text));
}

export function keywordHit(text: string | null, keywords: readonly string[]): string | null {
  if (!text) return null;
  return keywords.find((k) => containsTerm(text, k)) ?? null;
}

/** "@5511987651234" (or the LID) in the text, or one of the owner's names as a whole word. */
export function mentionsOwner(text: string | null, owner: OwnerIdentity): boolean {
  if (!text) return false;
  for (const id of owner.ids) {
    if (id.length >= 6 && new RegExp(`@${escapeRe(id)}(?!\\d)`).test(text)) return true;
  }
  return owner.names.some((n) => fold(n).trim().length >= 3 && containsTerm(text, n));
}
