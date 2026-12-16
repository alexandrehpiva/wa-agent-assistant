/** The `#word` the caret is in: where it starts, where it ends and what follows the `#`. */
export interface HashTrigger {
  /** Index of the `#`. */
  start: number;
  /** Index just after the last character of the word (the caret). */
  end: number;
  /** The text after the `#`, used to filter the list. */
  term: string;
}

/**
 * Finds the `#` trigger at the caret: the word ending at the caret must start with `#`, and that `#` must begin the
 * word (start of the text, or right after a space or a line break). It reads characters only, never meaning.
 */
export function findHashTrigger(text: string, caret: number): HashTrigger | null {
  if (caret < 0 || caret > text.length) return null;
  let start = caret;
  while (start > 0 && !/\s/.test(text.charAt(start - 1))) start -= 1;
  if (text.charAt(start) !== "#" || start >= caret) return null;
  return { start, end: caret, term: text.slice(start + 1, caret) };
}

/** The text without the trigger (the `#` and what was typed after it) and where the caret goes. */
export function removeHashTrigger(text: string, trigger: HashTrigger): { text: string; caret: number } {
  const before = text.slice(0, trigger.start);
  const after = text.slice(trigger.end);
  // Two spaces would be left where the word was (or one at the very start); keep at most one.
  const joined =
    (before === "" || /\s$/.test(before)) && after.startsWith(" ") ? before + after.slice(1) : before + after;
  return { text: joined, caret: before.length };
}
