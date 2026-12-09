/**
 * The owner's text in the conversation thread. Only CHARACTER normalization (case, accents, punctuation) to compare
 * session names and nicknames literally with what the owner said. No word list of any language decides anything
 * here: understanding the speech (anaphora, "yes", verbs, a direct-run request, a nickname said in a sentence) is the
 * model's job, which calls the tools with structured arguments.
 */

/** Lowercase, without accents or cedilla, only letters and digits separated by a single space. */
export function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036F]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Maximum length, in normalized characters, of a session nickname. */
export const MAX_ALIAS_CHARS = 40;
/** Maximum number of words in a session nickname. */
export const MAX_ALIAS_WORDS = 4;

/**
 * Shape of a nickname (structural): 2 to 40 normalized characters and 1 to 4 words. The content is not judged by a
 * word list; the nickname is saved by the tool the model calls, with the text that is literally in the owner's
 * message.
 */
export function isPlainAlias(phrase: string): boolean {
  const norm = normalizeText(phrase);
  if (norm.length < 2 || norm.length > MAX_ALIAS_CHARS) return false;
  const words = norm.split(" ").filter((w) => w !== "");
  return words.length >= 1 && words.length <= MAX_ALIAS_WORDS;
}

/** The (normalized) phrase appears in the (normalized) text as a whole sequence of words. */
export function containsPhrase(normalizedText: string, normalizedPhrase: string): boolean {
  if (normalizedPhrase === "") return false;
  return ` ${normalizedText} `.includes(` ${normalizedPhrase} `);
}

/**
 * The words of the (normalized) phrase appear in the (normalized) text whole and IN THE SAME ORDER, with at most
 * `maxGapWords` arbitrary words of the text between two consecutive words of the phrase. Structural: it counts word
 * positions and never judges which word ended up in the middle (voice transcription puts "the" in "for the WhatsApp
 * Web"). With `maxGapWords` 0 it is the same as `containsPhrase`.
 */
export function containsWordsInOrder(
  normalizedText: string,
  normalizedPhrase: string,
  maxGapWords: number,
): boolean {
  const phrase = normalizedPhrase.split(" ").filter((w) => w !== "");
  if (phrase.length === 0) return false;
  const words = normalizedText.split(" ").filter((w) => w !== "");
  const from = (pos: number, k: number): boolean => {
    if (k === phrase.length) return true;
    for (let next = pos + 1; next <= pos + 1 + maxGapWords && next < words.length; next += 1)
      if (words[next] === phrase[k] && from(next, k + 1)) return true;
    return false;
  };
  for (let start = 0; start < words.length; start += 1)
    if (words[start] === phrase[0] && from(start, 1)) return true;
  return false;
}
