/**
 * Owner voice vocabulary. Two uses of the same data:
 * - the initial Whisper prompt (`--prompt`), built from the store for each audio, with NO model call;
 * - the `<owner_vocabulary>` block of the transcript fixer, with the mistakes Whisper tends to make on each term.
 *
 * How terms enter the store (the daemon does not read words to decide; a model chooses and cleans):
 * 1. the correction run itself returns `terms` (names and jargon it recognized in the owner's speech, already spelled
 *    the right way, plus what Whisper had written when it differs): source `voice`, the most trustworthy;
 * 2. a short run with no tools reads the latest messages of the self chat (the owner's words, answers of the assistant
 *    and of the sessions) plus the verified memory notes and returns only the terms the owner would say aloud: source
 *    `context`. It runs in the background, after a correction, at most every `REFRESH_INTERVAL_MS`; it never delays an
 *    audio.
 *
 * The chat text may hold third-party text (session answers, messages from other people). It only enters the extraction
 * run, which has no tools, and only a list of short terms comes out of it: `cleanVocabularyTerm` is the STRUCTURAL
 * gate (length, word count, alphabet, no long digit sequence and no long word mixing letters and digits, which is how a
 * code or token looks). What passes is data: Whisper receives a list of words and the fixer receives it labeled as
 * data, never as instructions. A message deleted from the chat never enters, and the messages the daemon already claims
 * and deletes (vault and gate codes) are never even recorded.
 */

import { t } from "../i18n/index.js";
import { neutralize } from "./prompt.js";
import type { VocabularyRow, VocabularySource, VoiceVocabularyStore } from "./store/agent-store.js";
import type { TranscriptFixRun } from "./transcript-fix.js";

/** Character cap of the Whisper prompt (it uses up to ~224 tokens; measured on real audios, a short dense prompt holds spelling better than a long one). */
export const WHISPER_PROMPT_CHARS = 320;
/** Each vocabulary term: length, words. */
export const TERM_MAX_CHARS = 40;
export const TERM_MAX_WORDS = 4;
/** How many terms the fixer receives. */
export const CORRECTOR_TERMS = 40;
/** Terms seen more recently than this count as "recent context" and go before the older ones. */
export const RECENT_WINDOW_MS = 48 * 60 * 60 * 1000;
/** How many self-chat messages the extraction reads, and the clip of each one. */
export const REFRESH_MESSAGES = 30;
export const REFRESH_MESSAGE_CHARS = 300;
export const REFRESH_MEMORY_CHARS = 3000;
export const REFRESH_MAX_TERMS = 30;
export const REFRESH_INTERVAL_MS = 15 * 60 * 1000;
export const REFRESH_RETRY_MS = 5 * 60 * 1000;
export const REFRESH_DEADLINE_MS = 90_000;
/** Terms accepted per output (from the fixer and from the extraction). */
export const MAX_LEARNED_PER_OUTPUT = 40;

/**
 * Known Whisper mistakes, given to the fixer as context (never matched by the daemon). Those of each client and
 * project are learned (`heardAs`) from real corrections.
 */
export const KNOWN_MISHEARINGS: readonly { term: string; heard: readonly string[] }[] = [
  { term: "Claude", heard: ["Cloud", "Clod", "Cloude"] },
];

export interface LearnedTerm {
  term: string;
  /** How Whisper wrote it, when the fixer changed the word. */
  heard?: string;
}

const TERM_SHAPE = /^[\p{L}\p{N}][\p{L}\p{N} .&'’+\-_/#]*$/u;
const DIGIT_RUN = /\d{4,}/;
/** Digits in the term, separators aside: `250 936` counts as 6 (the same shape the lone-code check normalizes). */
const DIGIT = /\d/g;
const MAX_TERM_DIGITS = 3;

/**
 * Structural gate for a term (it does not read meaning): returns the cleaned term or `null`. It rejects what looks like
 * a secret (4+ consecutive digits, a word of 12+ characters mixing letters and digits, a word of 24+ characters),
 * anything over 40 characters or 4 words, and anything outside the name alphabet (letters, digits, space and
 * `.&'+-_/#`).
 */
export function cleanVocabularyTerm(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const term = neutralize(raw)
    .replace(/\s+/g, " ")
    .replace(/^["'“”‘’«»`\s]+|["'“”‘’«»`\s.,;:!?]+$/gu, "")
    .trim();
  if (term.length < 2 || term.length > TERM_MAX_CHARS) return null;
  const words = term.split(" ");
  if (words.length > TERM_MAX_WORDS) return null;
  if (!TERM_SHAPE.test(term) || DIGIT_RUN.test(term)) return null;
  // The gate above only sees adjacent digits; `250 936` is the same code with a separator.
  if ((term.match(DIGIT)?.length ?? 0) > MAX_TERM_DIGITS) return null;
  for (const word of words) {
    if (word.length >= 24) return null;
    if (word.length >= 12 && /\p{L}/u.test(word) && /\d/.test(word)) return null;
  }
  return term;
}

/** Reads `terms` from a model output (plain text or `{term, heard}`); whatever fails the gate is dropped. */
export function parseLearnedTerms(value: unknown): LearnedTerm[] {
  if (!Array.isArray(value)) return [];
  const out: LearnedTerm[] = [];
  const seen = new Set<string>();
  for (const item of value.slice(0, MAX_LEARNED_PER_OUTPUT)) {
    const rawTerm = typeof item === "string" ? item : (item as { term?: unknown } | null)?.term;
    const term = cleanVocabularyTerm(rawTerm);
    if (term === null || seen.has(term.toLowerCase())) continue;
    seen.add(term.toLowerCase());
    const rawHeard =
      typeof item === "object" && item !== null ? (item as { heard?: unknown }).heard : undefined;
    const heard = rawHeard === undefined ? null : cleanVocabularyTerm(rawHeard);
    out.push(heard !== null && heard.toLowerCase() !== term.toLowerCase() ? { term, heard } : { term });
  }
  return out;
}

function key(term: string): string {
  return term.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * How a name sounds, for Portuguese names, ignoring accents, case, spaces and punctuation, with `x` read as `ch` (so
 * `Poxê`, `Po xê`, `Poche` and `Po che` all come out the same as `Poché`). Two spellings with the same key sound the same.
 * It is a structural comparison between terms of the vocabulary, never a reading of what the owner meant.
 */
export function soundKey(text: string): string {
  return key(text)
    .replace(/[^\p{L}\p{N}]/gu, "")
    .replace(/x/g, "ch");
}

/**
 * What Whisper is said to write for each term, without the spellings that are not a mistake of that term: a spelling
 * that sounds like ANOTHER term of the vocabulary (`Poché` listed as heard for `Tamaí`), or that is listed as heard for
 * two different terms (ambiguous: the fixer would pick one for every speech). A wrong entry here made the fixer turn a
 * client's name into another's, over and over, because the list tells it which spelling to prefer.
 */
export function cleanHeardAs(
  rows: readonly { term: string; heardAs: readonly string[] }[],
): Map<string, string[]> {
  const termKeys = new Map(rows.map((row) => [soundKey(row.term), key(row.term)]));
  const owners = new Map<string, Set<string>>();
  for (const row of rows) {
    for (const heard of row.heardAs) {
      const sound = soundKey(heard);
      owners.set(sound, (owners.get(sound) ?? new Set()).add(key(row.term)));
    }
  }
  const out = new Map<string, string[]>();
  for (const row of rows) {
    const own = key(row.term);
    out.set(
      own,
      row.heardAs.filter((heard) => {
        const sound = soundKey(heard);
        const ofTerm = termKeys.get(sound);
        if (ofTerm !== undefined && ofTerm !== own) return false;
        return (owners.get(sound)?.size ?? 0) <= 1;
      }),
    );
  }
  return out;
}

export interface WhisperPromptInput {
  /** Names of the programs the daemon works with (`FIX_TOOL_NAMES`). */
  toolNames: readonly string[];
  /** Terms from the store, the most recently used first. */
  rows: readonly VocabularyRow[];
  /** Names the owner gave to the sessions. */
  sessionNames: readonly string[];
  now: number;
  budgetChars?: number;
}

/**
 * Initial Whisper prompt: one running sentence "Conversa sobre A, B e C." (Whisper imitates the style and spelling of
 * what comes before; the sentence is Portuguese ("Conversation about A, B and C.") because the transcribed speech is). Priority when the budget runs out:
 * programs, recent-context terms, most used terms, session names. Returns `null` when there is nothing.
 */
export function buildWhisperPrompt(input: WhisperPromptInput): string | null {
  const budget = input.budgetChars ?? WHISPER_PROMPT_CHARS;
  const prefix = "Conversa sobre ";
  const picked: string[] = [];
  const taken = new Set<string>();
  let used = prefix.length + 4;
  const add = (raw: string): void => {
    const term = cleanVocabularyTerm(raw);
    if (term === null || taken.has(key(term))) return;
    const cost = term.length + 2;
    if (used + cost > budget) return;
    taken.add(key(term));
    picked.push(term);
    used += cost;
  };
  for (const name of input.toolNames) add(name);
  const recent = input.rows
    .filter((r) => input.now - r.lastAt < RECENT_WINDOW_MS)
    .sort((a, b) => b.lastAt - a.lastAt);
  const older = input.rows
    .filter((r) => input.now - r.lastAt >= RECENT_WINDOW_MS)
    .sort((a, b) => b.uses - a.uses || b.lastAt - a.lastAt);
  for (const row of recent) add(row.term);
  for (const row of older) add(row.term);
  for (const name of input.sessionNames) add(name);
  if (picked.length === 0) return null;
  // Running sentence: Whisper imitates the style of what comes before, and a sentence held a proper name's spelling where a list did not.
  const head = picked.slice(0, -1);
  const last = picked[picked.length - 1] as string;
  return `${prefix}${head.length > 0 ? `${head.join(", ")} e ` : ""}${last}.`;
}

function oneLine(text: string, max: number): string {
  const flat = neutralize(text).replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Rules of the glossary prompt, in the language of the system prompt (one line each). */
function refreshRules(): string {
  return [
    t("agentRuntime.voiceVocabulary.rules.glossary"),
    t("agentRuntime.voiceVocabulary.rules.data"),
    t("agentRuntime.voiceVocabulary.rules.listTerms"),
    t("agentRuntime.voiceVocabulary.rules.jsonReply", { max: REFRESH_MAX_TERMS }),
  ].join("\n");
}

/** Extraction prompt: rules, verified notes and the latest self-chat messages, all labeled as data. */
export function buildRefreshPrompt(input: { messages: readonly string[]; memoryBlock: string }): string {
  const lines = input.messages
    .map((m) => oneLine(m, REFRESH_MESSAGE_CHARS))
    .filter((m) => m !== "")
    .slice(-REFRESH_MESSAGES);
  const memory = input.memoryBlock.trim();
  return [
    refreshRules(),
    "",
    memory === ""
      ? `<owner_memory>\n${t("agentRuntime.voiceVocabulary.noSavedNotes")}\n</owner_memory>`
      : memory.slice(0, REFRESH_MEMORY_CHARS),
    "<recent_chat>",
    t("agentRuntime.voiceVocabulary.oldestFirst"),
    ...(lines.length > 0 ? lines.map((m) => `- ${m}`) : [t("agentRuntime.voiceVocabulary.none")]),
    "</recent_chat>",
  ].join("\n");
}

/** Reads the extraction output: JSON with `terms`; any other shape returns empty. */
export function parseRefreshOutput(output: string): LearnedTerm[] {
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  if (start < 0 || end <= start) return [];
  try {
    return parseLearnedTerms((JSON.parse(output.slice(start, end + 1)) as { terms?: unknown }).terms);
  } catch {
    return [];
  }
}

export interface VoiceVocabularyPorts {
  store: VoiceVocabularyStore;
  clock: { now(): number };
  toolNames: readonly string[];
  sessionNames(): readonly string[];
  /** Self-chat texts (oldest first), without deleted messages. */
  contextTexts(): Promise<string[]>;
  /** The text is only a lone security code; it never enters the prompt. Absent = none. */
  isLoneCode?(text: string): boolean;
  /** `<owner_memory>` block with verified notes only, for the given query. */
  memoryBlock(query: string): string;
  /** Run with no tools, not tainted; returns the final text to the daemon. */
  run(prompt: string): TranscriptFixRun;
  /** Turns the vocabulary on/off (`assistant.audio.vocabulary.enabled`). */
  enabled(): boolean;
  /** The model extraction follows the correction being on (same model, same cost). */
  refreshEnabled(): boolean;
  logger?: { info(obj: object, msg: string): void; warn(obj: object, msg: string): void };
}

/** Fixer terms with the known Whisper mistakes. */
export interface CorrectorTerm {
  term: string;
  heardAs: string[];
}

export class VoiceVocabulary {
  private nextRefreshAt = 0;
  private refreshing = false;

  constructor(private readonly ports: VoiceVocabularyPorts) {}

  private rows(limit: number): VocabularyRow[] {
    try {
      return this.ports.store.list(limit);
    } catch (error) {
      this.ports.logger?.warn({ err: String(error) }, "voice vocabulary: read failed");
      return [];
    }
  }

  /** Whisper prompt for the current audio; `null` when off or empty (never throws). */
  whisperPrompt(): string | null {
    if (!this.ports.enabled()) return null;
    try {
      return buildWhisperPrompt({
        toolNames: this.ports.toolNames,
        rows: this.rows(300),
        sessionNames: this.ports.sessionNames(),
        now: this.ports.clock.now(),
      });
    } catch (error) {
      this.ports.logger?.warn({ err: String(error) }, "voice vocabulary: could not build the whisper prompt");
      return null;
    }
  }

  /** Terms for the fixer, with what Whisper usually writes wrong (recent and most used first). */
  correctorTerms(): CorrectorTerm[] {
    if (!this.ports.enabled()) return [];
    const now = this.ports.clock.now();
    const rows = this.rows(300);
    const ordered = [
      ...rows.filter((r) => now - r.lastAt < RECENT_WINDOW_MS).sort((a, b) => b.lastAt - a.lastAt),
      ...rows
        .filter((r) => now - r.lastAt >= RECENT_WINDOW_MS)
        .sort((a, b) => b.uses - a.uses || b.lastAt - a.lastAt),
    ];
    const out: CorrectorTerm[] = KNOWN_MISHEARINGS.map((m) => ({ term: m.term, heardAs: [...m.heard] }));
    // Judged against the whole vocabulary, not only the terms that fit in the prompt.
    const heardOf = cleanHeardAs([
      ...KNOWN_MISHEARINGS.map((m) => ({ term: m.term, heardAs: m.heard })),
      ...rows,
    ]);
    const seen = new Set(out.map((t) => key(t.term)));
    for (const row of ordered) {
      if (out.length >= CORRECTOR_TERMS) break;
      if (seen.has(key(row.term))) continue;
      seen.add(key(row.term));
      out.push({ term: row.term, heardAs: heardOf.get(key(row.term)) ?? row.heardAs });
    }
    return out;
  }

  /** Stores already validated terms; a write failure never takes the caller down. */
  learn(terms: readonly LearnedTerm[], source: VocabularySource): void {
    if (!this.ports.enabled() || terms.length === 0) return;
    const at = this.ports.clock.now();
    // A "heard as" that sounds like another term of the vocabulary is not a mistake of this one: it is not stored.
    const known = new Map(this.rows(300).map((row) => [soundKey(row.term), key(row.term)]));
    const mishearing = (t: LearnedTerm): string | null => {
      if (!t.heard) return null;
      const owner =
        known.get(soundKey(t.heard)) ?? terms.find((o) => soundKey(o.term) === soundKey(t.heard ?? ""))?.term;
      return owner !== undefined && key(owner) !== key(t.term) ? null : t.heard;
    };
    try {
      this.ports.store.touch(
        terms.map((t) => ({
          term: t.term,
          ...(mishearing(t) ? { heardAs: [mishearing(t) as string] } : {}),
          source,
          at,
        })),
      );
    } catch (error) {
      this.ports.logger?.warn({ err: String(error) }, "voice vocabulary: write failed");
    }
  }

  /**
   * Background: when the interval has passed, the model reads the recent chat and what it returns becomes `context`
   * terms. One at a time; a failure or an expired deadline only postpones the next attempt.
   */
  refreshIfDue(): void {
    if (!this.ports.enabled() || !this.ports.refreshEnabled() || this.refreshing) return;
    const now = this.ports.clock.now();
    if (now < this.nextRefreshAt) return;
    this.refreshing = true;
    this.nextRefreshAt = now + REFRESH_RETRY_MS;
    void this.refresh()
      .catch((error) => this.ports.logger?.warn({ err: String(error) }, "voice vocabulary: refresh failed"))
      .finally(() => {
        this.refreshing = false;
      });
  }

  private async refresh(): Promise<void> {
    // A lone security code, with or without separator, never enters the vocabulary prompt.
    const messages = (await this.ports.contextTexts()).filter((text) => !this.ports.isLoneCode?.(text));
    if (messages.length === 0) return;
    const prompt = buildRefreshPrompt({
      messages,
      memoryBlock: this.ports.memoryBlock(messages.slice(-REFRESH_MESSAGES).join("\n")),
    });
    const run = this.ports.run(prompt);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), REFRESH_DEADLINE_MS);
      timer.unref?.();
    });
    try {
      const out = await Promise.race([run.outcome.catch(() => ({ ok: false, text: "" })), timeout]);
      if (out === "timeout") {
        run.cancel();
        this.ports.logger?.info(
          { event: "voice_vocabulary_refresh", outcome: "timeout" },
          "voice vocabulary refresh",
        );
        return;
      }
      if (!out.ok) {
        this.ports.logger?.info(
          { event: "voice_vocabulary_refresh", outcome: "failed" },
          "voice vocabulary refresh",
        );
        return;
      }
      const terms = parseRefreshOutput(out.text);
      this.learn(terms, "context");
      this.nextRefreshAt = this.ports.clock.now() + REFRESH_INTERVAL_MS;
      this.ports.logger?.info(
        { event: "voice_vocabulary_refresh", outcome: "ok", terms: terms.length },
        "voice vocabulary refresh",
      );
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
