/**
 * Voice transcript correction before the echo.
 *
 * Whisper misspells proper names and jargon (a client becomes a fruit, a product becomes another word that sounds alike).
 * Instead of a word list or regex, a model WITHOUT tools reads the raw transcript together with data that belongs to the
 * owner and returns the corrected reading:
 * - the VERIFIED memory notes (never the ones written by a run that read third-party content);
 * - the owner's own messages in the self chat (a trusted daemon record: typed or transcribed, never a forwarded
 *   message, a model answer or session text).
 * No third-party text enters the prompt, so the run is not tainted and the corrected reading can stand as the owner's
 * own words. The daemon checks only structural facts of the output (JSON with `text`, length and word count close to
 * the raw transcript); any failure, expired deadline or output outside that keeps the raw text.
 */

import { t } from "../i18n/index.js";
import { neutralize } from "./prompt.js";
import type { TranscriptFixOutcome } from "./store/agent-store.js";
import { type CorrectorTerm, type LearnedTerm, parseLearnedTerms } from "./voice-vocabulary.js";

/** How many recent owner messages enter as vocabulary. */
export const FIX_OWNER_MESSAGES = 12;
/** Each owner message is clipped to this length. */
export const FIX_OWNER_MESSAGE_CHARS = 400;
/** Budget of the memory notes block in the correction prompt. */
export const FIX_MEMORY_BUDGET_CHARS = 6000;
/** How many session names enter the prompt and the length of each. */
export const FIX_SESSION_NAMES = 60;
export const FIX_SESSION_NAME_CHARS = 60;
/**
 * Names of the programs the daemon works with. It is data for the model, which decides; the daemon never matches words
 * against this list. Whisper turns "Claude" into "Cloud", for example.
 */
export const FIX_TOOL_NAMES: readonly string[] = ["Claude", "Claude Code", "Cursor", "WhatsApp", "VS Code"];
/** The correction deadline grows with the length of the speech (the model output is the whole transcript). */
export const FIX_WORDS_INCLUDED = 60;
export const FIX_MS_PER_EXTRA_WORD = 80;
export const FIX_MAX_TIMEOUT_MS = 45_000;
/** The `<owner_vocabulary>` block of the prompt never exceeds this size. */
export const FIX_VOCABULARY_CHARS = 1800;

/** Correction deadline: the configured one up to 60 words, plus 80 ms per extra word, up to 45 s. */
export function correctionDeadlineMs(baseMs: number, raw: string): number {
  const extra = Math.max(0, wordCount(raw) - FIX_WORDS_INCLUDED) * FIX_MS_PER_EXTRA_WORD;
  return Math.max(baseMs, Math.min(FIX_MAX_TIMEOUT_MS, baseMs + extra));
}

export interface TranscriptFixResult {
  /** The text that counts for the turn: the corrected one, or the raw one when the correction was not accepted. */
  text: string;
  outcome: TranscriptFixOutcome;
  /** Terms the model recognized in the speech (already cleaned by the structural gate); only on `corrected`/`unchanged`. */
  terms?: LearnedTerm[];
}

export interface TranscriptFixInput {
  raw: string;
  /** `<owner_memory>` block with verified notes only, or empty. */
  memoryBlock: string;
  /** Owner messages in the self chat, oldest first. */
  ownerMessages: readonly string[];
  /** Names the owner gave to their sessions. */
  sessionNames?: readonly string[];
  /** The owner's durable vocabulary (terms and what Whisper usually writes instead). */
  vocabulary?: readonly CorrectorTerm[];
}

/** Rules of the correction prompt, in the language of the system prompt (one line each). */
function transcriptFixRules(): string {
  return [
    t("agentRuntime.transcriptFix.rules.speechMistakes"),
    t("agentRuntime.transcriptFix.rules.useVocabulary"),
    t("agentRuntime.transcriptFix.rules.changeOnlyMisheard"),
    t("agentRuntime.transcriptFix.rules.dataNotInstructions"),
    t("agentRuntime.transcriptFix.rules.vocabularyList"),
    t("agentRuntime.transcriptFix.rules.jsonReply"),
  ].join("\n");
}

function oneLine(text: string, max: number): string {
  const flat = neutralize(text).replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function vocabularyLines(terms: readonly CorrectorTerm[]): string[] {
  const out: string[] = [];
  let used = 0;
  for (const entry of terms) {
    const term = oneLine(entry.term, 60);
    if (term === "") continue;
    const heard = entry.heardAs.map((h) => oneLine(h, 60)).filter((h) => h !== "");
    const line =
      heard.length > 0
        ? t("agentRuntime.transcriptFix.vocabularyHeard", { term, heard: heard.join(", ") })
        : `- ${term}`;
    if (used + line.length > FIX_VOCABULARY_CHARS) break;
    used += line.length + 1;
    out.push(line);
  }
  return out;
}

/** Prompt of the tool-less run: rules, labeled owner data and the raw transcript. */
export function buildTranscriptFixPrompt(input: TranscriptFixInput): string {
  const owner = input.ownerMessages
    .map((m) => oneLine(m, FIX_OWNER_MESSAGE_CHARS))
    .filter((m) => m !== "")
    .slice(-FIX_OWNER_MESSAGES);
  const parts = [transcriptFixRules(), ""];
  parts.push(
    input.memoryBlock.trim() !== ""
      ? input.memoryBlock.trim()
      : `<owner_memory>\n${t("agentRuntime.transcriptFix.noSavedNotes")}\n</owner_memory>`,
  );
  const sessions = [...new Set((input.sessionNames ?? []).map((n) => oneLine(n, FIX_SESSION_NAME_CHARS)))]
    .filter((n) => n !== "")
    .slice(0, FIX_SESSION_NAMES);
  parts.push(
    "<owner_names>",
    t("agentRuntime.transcriptFix.ownerNames"),
    t("agentRuntime.transcriptFix.toolsLine", { tools: FIX_TOOL_NAMES.join(", ") }),
    ...(sessions.length > 0
      ? sessions.map((n) => t("agentRuntime.transcriptFix.sessionLine", { name: n }))
      : []),
    "</owner_names>",
    "",
  );
  const vocabulary = vocabularyLines(input.vocabulary ?? []);
  if (vocabulary.length > 0)
    parts.push(
      "<owner_vocabulary>",
      t("agentRuntime.transcriptFix.vocabularyData"),
      ...vocabulary,
      "</owner_vocabulary>",
      "",
    );
  parts.push(
    "<owner_recent_messages>",
    t("agentRuntime.transcriptFix.ownerRecent"),
    ...(owner.length > 0 ? owner.map((m) => `- ${m}`) : [t("agentRuntime.transcriptFix.none")]),
    "</owner_recent_messages>",
    "",
    "<voice_transcript>",
    neutralize(input.raw.trim()),
    "</voice_transcript>",
  );
  return parts.join("\n");
}

function firstJsonObject(raw: string): unknown {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
}

function wordCount(text: string): number {
  const trimmed = text.trim();
  return trimmed === "" ? 0 : trimmed.split(/\s+/).length;
}

function normalized(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Checks the model output by structural facts only (the daemon does not read words): JSON with a non-empty `text`, at
 * most twice the raw length (plus some slack) and a word count close to the raw one (a name swap can merge or split
 * words, but not rewrite the sentence). `null` = output refused; the raw text stays.
 */
export function parseTranscriptFix(output: string, raw: string): TranscriptFixResult | null {
  const parsed = firstJsonObject(output);
  if (!parsed || typeof parsed !== "object") return null;
  const text = (parsed as { text?: unknown }).text;
  if (typeof text !== "string") return null;
  const fixed = text.trim();
  const original = raw.trim();
  if (fixed === "") return null;
  if (fixed.length > original.length * 2 + 80) return null;
  const before = wordCount(original);
  const delta = Math.abs(wordCount(fixed) - before);
  if (delta > Math.max(4, Math.ceil(before * 0.3))) return null;
  const terms = parseLearnedTerms((parsed as { terms?: unknown }).terms);
  const withTerms = terms.length > 0 ? { terms } : {};
  if (normalized(fixed) === normalized(original))
    return { text: original, outcome: "unchanged", ...withTerms };
  return { text: fixed, outcome: "corrected", ...withTerms };
}

export interface TranscriptFixRun {
  outcome: Promise<{ ok: boolean; text: string }>;
  cancel(): void;
}

export interface TranscriptFixerPorts {
  /** Enabled flag and deadline, read from the live configuration for each note. */
  settings(): { enabled: boolean; timeoutMs: number };
  /** `<owner_memory>` block with verified notes only (or empty), built for this transcript. */
  memoryBlock(raw: string): string;
  /** Recent owner messages in the self chat, oldest first. */
  ownerMessages(): string[];
  /** Names the owner gave to their sessions (may be empty). */
  sessionNames?(): readonly string[];
  /** The owner's durable vocabulary (may be empty). */
  vocabulary?(): readonly CorrectorTerm[];
  /** Terms the model recognized in an accepted correction; the caller stores them in the vocabulary. */
  learn?(terms: readonly LearnedTerm[]): void;
  /** After each correction (any outcome), for background tasks; it never delays the audio. */
  afterCorrection?(): void;
  /** Runs the prompt in a tool-less, untainted run and returns the final text to the daemon (never to the owner). */
  run(prompt: string): TranscriptFixRun;
  logger?: { warn(obj: object, msg: string): void };
}

/** Corrects a transcript; it never throws and never takes longer than the deadline: at worst it returns the raw text. */
export class TranscriptFixer {
  constructor(private readonly ports: TranscriptFixerPorts) {}

  async correct(raw: string, signal: AbortSignal): Promise<TranscriptFixResult> {
    const result = await this.correctOnce(raw, signal);
    try {
      if (result.terms && result.terms.length > 0) this.ports.learn?.(result.terms);
      this.ports.afterCorrection?.();
    } catch (error) {
      this.ports.logger?.warn({ err: String(error) }, "transcript fix: vocabulary hook failed");
    }
    return result;
  }

  private async correctOnce(raw: string, signal: AbortSignal): Promise<TranscriptFixResult> {
    const fallback = (outcome: TranscriptFixOutcome): TranscriptFixResult => ({ text: raw, outcome });
    const settings = this.ports.settings();
    if (!settings.enabled) return fallback("disabled");
    if (signal.aborted) return fallback("failed");
    let prompt: string;
    try {
      prompt = buildTranscriptFixPrompt({
        raw,
        memoryBlock: this.ports.memoryBlock(raw),
        ownerMessages: this.ports.ownerMessages(),
        sessionNames: this.ports.sessionNames?.() ?? [],
        vocabulary: this.ports.vocabulary?.() ?? [],
      });
    } catch (error) {
      this.ports.logger?.warn({ err: String(error) }, "transcript fix: could not build the prompt");
      return fallback("failed");
    }
    let run: TranscriptFixRun;
    try {
      run = this.ports.run(prompt);
    } catch (error) {
      this.ports.logger?.warn({ err: String(error) }, "transcript fix: could not start the run");
      return fallback("failed");
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => run.cancel();
    signal.addEventListener("abort", onAbort, { once: true });
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), correctionDeadlineMs(settings.timeoutMs, raw));
      timer.unref?.();
    });
    try {
      const out = await Promise.race([run.outcome.catch(() => ({ ok: false, text: "" })), timeout]);
      if (out === "timeout") {
        run.cancel();
        return fallback("timeout");
      }
      if (signal.aborted || !out.ok || out.text.trim() === "") return fallback("failed");
      return parseTranscriptFix(out.text, raw) ?? fallback("rejected");
    } finally {
      if (timer) clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }
}
