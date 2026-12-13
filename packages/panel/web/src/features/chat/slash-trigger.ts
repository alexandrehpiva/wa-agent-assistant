/** The `/command` the caret is in: only the first word of the message can be one. */
export interface SlashTrigger {
  /** What follows the `/` up to the caret, used to filter the commands. */
  term: string;
  /** Index just after the word (the caret). */
  end: number;
}

/**
 * The text starts with `/` and the caret is still inside that first word (no space or line break before it). It reads
 * characters only, never meaning.
 */
export function findSlashTrigger(text: string, caret: number): SlashTrigger | null {
  if (!text.startsWith("/") || caret < 1 || caret > text.length) return null;
  const word = text.slice(0, caret);
  if (/\s/.test(word)) return null;
  return { term: word.slice(1), end: caret };
}

/** The text with the first word replaced by the chosen command and one space after it, and where the caret goes. */
export function applyCommand(
  text: string,
  trigger: SlashTrigger,
  name: string,
): { text: string; caret: number } {
  const rest = text.slice(trigger.end).replace(/^[^\s]*/, "");
  const head = `/${name} `;
  const tail = rest.startsWith(" ") ? rest.slice(1) : rest;
  return { text: head + tail, caret: head.length };
}

/** Commands whose name starts with what was typed after the `/` (case aside). */
export function filterCommands<T extends { name: string }>(commands: readonly T[], term: string): T[] {
  const needle = term.toLowerCase();
  return commands.filter((command) => command.name.toLowerCase().startsWith(needle));
}
