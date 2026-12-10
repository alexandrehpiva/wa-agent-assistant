/**
 * Words the owner TYPES, as opposed to the text the product SHOWS. Input is accepted in every supported language
 * at once, whatever language is configured: a "sim" is an approval even when replies are in English. Only what
 * the product shows follows the configured locale (see `index.ts`).
 *
 * Every entry is lower case. Matching is case-insensitive; accents are handled by the callers that need it.
 */
import type { Locale } from "./locales.js";

/** Chat commands, by canonical name (the English word that the code switches on). */
export const COMMAND_IDS = [
  "pause",
  "resume",
  "cancel",
  "status",
  "retry",
  "new",
  "usage",
  "help",
  "lang",
  "yes",
  "no",
] as const;

export type CommandId = (typeof COMMAND_IDS)[number];

export interface Vocabulary {
  /** Slash command spellings (without the slash) per canonical command. The canonical name itself is always accepted. */
  commands: Readonly<Record<CommandId, readonly string[]>>;
  /** Words that approve / refuse a pending request (`yes A7K2`, `/sim A7K2`). */
  approveWords: readonly string[];
  refuseWords: readonly string[];
  /** `/watches`: list the watches. */
  watchListWords: readonly string[];
  /** `/watch <verb> NAME`: the word after the slash and the verbs. */
  watchWords: readonly string[];
  watchPauseVerbs: readonly string[];
  watchResumeVerbs: readonly string[];
  watchRemoveVerbs: readonly string[];
  /** Active hours and schedules: "no restriction", every day, Monday to Friday. */
  alwaysWords: readonly string[];
  everyDayWords: readonly string[];
  weekdaysWords: readonly string[];
  /** Weekday names by `Date#getDay()` index (0 = Sunday); the first three letters, accents removed. */
  dayPrefixes: readonly [
    readonly string[],
    readonly string[],
    readonly string[],
    readonly string[],
    readonly string[],
    readonly string[],
    readonly string[],
  ];
}

export const VOCABULARY: Readonly<Record<Locale, Vocabulary>> = {
  "en-US": {
    commands: {
      pause: [],
      resume: [],
      cancel: [],
      status: [],
      retry: [],
      new: [],
      usage: [],
      help: [],
      lang: ["language"],
      yes: ["y"],
      no: ["n", "deny"],
    },
    approveWords: ["yes", "y"],
    refuseWords: ["no", "n", "deny"],
    watchListWords: ["watches"],
    watchWords: ["watch"],
    watchPauseVerbs: ["pause"],
    watchResumeVerbs: ["resume"],
    watchRemoveVerbs: ["delete"],
    alwaysWords: ["always"],
    everyDayWords: ["all", "daily"],
    weekdaysWords: ["weekdays"],
    dayPrefixes: [["sun"], ["mon"], ["tue"], ["wed"], ["thu"], ["fri"], ["sat"]],
  },
  "pt-BR": {
    commands: {
      pause: ["pausar"],
      resume: ["retomar"],
      cancel: ["cancelar"],
      status: [],
      retry: ["repetir", "tentar"],
      new: ["novo", "nova"],
      usage: ["uso"],
      help: ["ajuda"],
      lang: ["idioma", "lingua", "língua"],
      yes: ["sim"],
      no: ["nao", "não"],
    },
    approveWords: ["sim"],
    refuseWords: ["nao", "não"],
    watchListWords: ["vig", "vigi", "vigia", "vigias", "vigilia", "vigilias", "vigília", "vigílias"],
    watchWords: ["vigia", "vigilia", "vigília"],
    watchPauseVerbs: ["pausa", "pausar"],
    watchResumeVerbs: ["retoma", "retomar", "ativa", "ativar", "reativa", "reativar"],
    watchRemoveVerbs: ["apaga", "apagar", "remove", "remover", "exclui", "excluir"],
    alwaysWords: ["sempre"],
    everyDayWords: ["todos"],
    weekdaysWords: ["uteis", "úteis"],
    dayPrefixes: [["dom"], ["seg"], ["ter"], ["qua"], ["qui"], ["sex"], ["sab", "sáb"]],
  },
};

/** The union, across all locales, of one list of the vocabulary (de-duplicated, first occurrence wins). */
export function wordsOf(pick: (vocabulary: Vocabulary) => readonly string[]): string[] {
  const seen = new Set<string>();
  for (const vocabulary of Object.values(VOCABULARY)) {
    for (const word of pick(vocabulary)) seen.add(word);
  }
  return [...seen];
}

/** Escapes text for a RegExp source. */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Alternation source (`a|b|c`) of a word list, longest first so a prefix never shadows a longer word. */
export function alternation(words: readonly string[]): string {
  return [...words]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join("|");
}

/** Canonical command for a typed command word (`uso` -> `usage`), or `null`. */
export function commandIdOf(word: string): CommandId | null {
  const lower = word.toLowerCase();
  for (const id of COMMAND_IDS) {
    if (id === lower) return id;
    for (const vocabulary of Object.values(VOCABULARY)) {
      if (vocabulary.commands[id].includes(lower)) return id;
    }
  }
  return null;
}
