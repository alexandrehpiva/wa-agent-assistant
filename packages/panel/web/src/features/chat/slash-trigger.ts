/** The `/command` the caret is in: a word that starts with `/`, at the start of the text or after a space or line break. */
export interface SlashTrigger {
  /** What follows the `/` up to the caret, used to filter the commands. */
  term: string;
  /** Index of the `/`. */
  start: number;
  /** Index just after the typed part (the caret). */
  end: number;
}

/**
 * The caret is inside a word that starts with `/` and follows whitespace (or the start). It reads characters only,
 * never meaning: a `/` inside a word (a path, an address) is not one.
 */
export function findSlashTrigger(text: string, caret: number): SlashTrigger | null {
  if (caret < 1 || caret > text.length) return null;
  const before = text.slice(0, caret);
  const start = Math.max(before.lastIndexOf(" "), before.lastIndexOf("\n"), before.lastIndexOf("\t")) + 1;
  const word = before.slice(start);
  if (!word.startsWith("/") || /\s/.test(word)) return null;
  return { term: word.slice(1), start, end: caret };
}

/** The text with the word replaced by the chosen command and one space after it, and where the caret goes. */
export function applyCommand(
  text: string,
  trigger: SlashTrigger,
  name: string,
): { text: string; caret: number } {
  const rest = text.slice(trigger.end).replace(/^[^\s]*/, "");
  const head = `${text.slice(0, trigger.start)}/${name} `;
  const tail = rest.startsWith(" ") ? rest.slice(1) : rest;
  return { text: head + tail, caret: head.length };
}

const plain = (value: string): string => value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/**
 * Full-text search in the name and the description (case and accents aside). The name comes first: a name that
 * starts with the term, then one that contains it, then one whose description does. The original order is kept
 * inside each group.
 */
export function filterCommands<T extends { name: string; description?: string }>(
  commands: readonly T[],
  term: string,
): T[] {
  const needle = plain(term);
  if (needle === "") return [...commands];
  const ranked: { command: T; rank: number; index: number }[] = [];
  commands.forEach((command, index) => {
    const name = plain(command.name);
    const rank = name.startsWith(needle)
      ? 0
      : name.includes(needle)
        ? 1
        : plain(command.description ?? "").includes(needle)
          ? 2
          : -1;
    if (rank >= 0) ranked.push({ command, rank, index });
  });
  return ranked.sort((a, b) => a.rank - b.rank || a.index - b.index).map((entry) => entry.command);
}
