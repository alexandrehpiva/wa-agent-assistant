/**
 * Splits normalized text into sentences and into parts (voice notes) by estimated duration. Pure function. Kokoro
 * drops whole sentences when a chunk exceeds ~510 phonemes, so each chunk is one sentence, and a sentence longer
 * than `MAX_CHUNK_CHARS` is split at commas/semicolons and, as a last resort, by words. Abbreviations, decimals and
 * times do not end a sentence.
 */

export interface TextChunk {
  text: string;
  /** Silence after the chunk: 350 ms between sentences, 700 ms at a paragraph end. */
  pauseAfterMs: number;
}

export interface PlannedPart {
  /** 1, 2, 3... */
  index: number;
  chunks: TextChunk[];
  chars: number;
  /** Estimativa por caracteres (~15 por segundo, medido) mais as pausas. */
  estimatedSeconds: number;
}

export interface PartPlan {
  parts: PlannedPart[];
  estimatedSeconds: number;
  /** The text exceeded `maxTotalSeconds` (or arrived already cut): the last part ends with the spoken notice. */
  truncated: boolean;
}

export interface PlanOptions {
  /** Ceiling of each voice note, in seconds (default 300). */
  maxPartSeconds?: number;
  /** Ceiling of the sum of the parts, in seconds (default 1800). */
  maxTotalSeconds?: number;
  /** Spoken characters per second (default 15: 973 characters measured as 65.6 s). */
  charsPerSecond?: number;
  /** The text already arrived cut (`maxChars`): it ends with the notice even if the duration is not exceeded. */
  truncated?: boolean;
}

export const MAX_CHUNK_CHARS = 300;
export const SENTENCE_PAUSE_MS = 350;
export const PARAGRAPH_PAUSE_MS = 700;
/** Pause between pieces of a long sentence split at a comma. */
export const CLAUSE_PAUSE_MS = 200;
export const CHARS_PER_SECOND = 15;
export const DEFAULT_MAX_PART_SECONDS = 300;
export const DEFAULT_MAX_TOTAL_SECONDS = 1800;
/** Spoken at the end when the text was cut (Portuguese on purpose: it is read by the pt-BR voice). */
export const TRUNCATION_NOTICE = "O restante está no texto.";

/**
 * Words that, followed by a period, do not end the sentence (compared in lowercase; Portuguese abbreviations are
 * language data). "etc." is handled separately: it only ends the sentence when what follows starts with a capital.
 */
const ABBREVIATIONS: ReadonlySet<string> = new Set([
  "dr",
  "dra",
  "sr",
  "sra",
  "srta",
  "prof",
  "profa",
  "eng",
  "av",
  "pág",
  "pag",
  "tel",
  "obs",
  "aprox",
  "ex",
  "p",
  "vs",
  "nº",
  "n",
  "cia",
  "ltda",
  "jr",
  "sto",
  "sta",
]);

/** Sentence end: final punctuation, optional closing quote or parenthesis, then space or end. */
const SENTENCE_END = /[.!?…]+["'”’)\]]*(?=\s|$)/g;

function isAbbreviationEnd(text: string, punctuationStart: number): boolean {
  if (text[punctuationStart] !== ".") return false;
  if (text.slice(punctuationStart, punctuationStart + 2) === "..") return false;
  const word = /([\p{L}º]+)$/u.exec(text.slice(0, punctuationStart))?.[1];
  if (word === undefined) return false;
  // Inicial de nome ("J. R. Tolkien").
  if (word.length === 1 && /\p{Lu}/u.test(word)) return true;
  if (word.toLowerCase() === "etc") return !/^\s*\p{Lu}/u.test(text.slice(punctuationStart + 1));
  return ABBREVIATIONS.has(word.toLowerCase());
}

/** Sentences of a paragraph, without splitting an abbreviation, a decimal ("3.5") or a time ("14:30"). */
export function splitSentences(paragraph: string): string[] {
  const text = paragraph.replace(/\s+/g, " ").trim();
  if (text.length === 0) return [];
  const sentences: string[] = [];
  let start = 0;
  for (const match of text.matchAll(SENTENCE_END)) {
    const at = match.index ?? 0;
    if (isAbbreviationEnd(text, at)) continue;
    const end = at + match[0].length;
    const sentence = text.slice(start, end).trim();
    if (sentence.length > 0) sentences.push(sentence);
    start = end;
  }
  const tail = text.slice(start).trim();
  if (tail.length > 0) sentences.push(tail);
  return sentences;
}

/** Cuts by words into pieces of up to `max` characters (a word longer than `max` is split in the middle). */
function splitByWords(text: string, max: number): string[] {
  const pieces: string[] = [];
  let current = "";
  for (const word of text.split(" ")) {
    if (word.length > max) {
      if (current) pieces.push(current);
      for (let i = 0; i < word.length; i += max) pieces.push(word.slice(i, i + max));
      current = "";
      continue;
    }
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length > max) {
      pieces.push(current);
      current = word;
    } else current = candidate;
  }
  if (current) pieces.push(current);
  return pieces;
}

/** Long sentence: joins clauses (cut after a comma, semicolon or colon) up to `max` characters. */
export function splitLongSentence(sentence: string, max = MAX_CHUNK_CHARS): string[] {
  if (sentence.length <= max) return [sentence];
  const clauses = sentence
    .split(/(?<=[,;:])\s+/)
    .flatMap((c) => (c.length > max ? splitByWords(c, max) : [c]));
  const pieces: string[] = [];
  let current = "";
  for (const clause of clauses) {
    const candidate = current ? `${current} ${clause}` : clause;
    if (candidate.length > max && current) {
      pieces.push(current);
      current = clause;
    } else current = candidate;
  }
  if (current) pieces.push(current);
  return pieces;
}

/** Normalized text (paragraphs separated by a blank line) as chunks, each with its pause. */
export function toChunks(text: string): TextChunk[] {
  const chunks: TextChunk[] = [];
  const paragraphs = text.split(/\n\s*\n/).filter((p) => p.trim().length > 0);
  for (const paragraph of paragraphs) {
    const sentences = splitSentences(paragraph);
    sentences.forEach((sentence, s) => {
      const pieces = splitLongSentence(sentence);
      pieces.forEach((piece, p) => {
        const lastPiece = p === pieces.length - 1;
        const lastSentence = s === sentences.length - 1;
        const pauseAfterMs = !lastPiece
          ? CLAUSE_PAUSE_MS
          : lastSentence
            ? PARAGRAPH_PAUSE_MS
            : SENTENCE_PAUSE_MS;
        chunks.push({ text: piece, pauseAfterMs });
      });
    });
  }
  return chunks;
}

/** Estimated duration of a chunk: characters / rate, plus the pause. */
export function estimateChunkSeconds(chunk: TextChunk, charsPerSecond = CHARS_PER_SECOND): number {
  return chunk.text.length / charsPerSecond + chunk.pauseAfterMs / 1000;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/**
 * Groups the chunks into parts of up to `maxPartSeconds` (estimated). Stops at `maxTotalSeconds`: what is left is
 * not spoken and the last part gets the `TRUNCATION_NOTICE` notice. Text without chunks yields zero parts.
 */
export function planParts(text: string, options: PlanOptions = {}): PartPlan {
  const maxPart = options.maxPartSeconds ?? DEFAULT_MAX_PART_SECONDS;
  const maxTotal = options.maxTotalSeconds ?? DEFAULT_MAX_TOTAL_SECONDS;
  const cps = options.charsPerSecond ?? CHARS_PER_SECOND;
  const notice: TextChunk = { text: TRUNCATION_NOTICE, pauseAfterMs: 0 };
  const noticeSeconds = estimateChunkSeconds(notice, cps);
  const parts: PlannedPart[] = [];
  let truncated = options.truncated ?? false;
  let total = 0;
  let current: TextChunk[] = [];
  let currentSeconds = 0;
  const flush = () => {
    if (current.length === 0) return;
    parts.push({
      index: parts.length + 1,
      chunks: current,
      chars: current.reduce((sum, c) => sum + c.text.length, 0),
      estimatedSeconds: round1(currentSeconds),
    });
    current = [];
    currentSeconds = 0;
  };
  for (const chunk of toChunks(text)) {
    const seconds = estimateChunkSeconds(chunk, cps);
    if (total + seconds + noticeSeconds > maxTotal) {
      truncated = true;
      break;
    }
    if (current.length > 0 && currentSeconds + seconds > maxPart) flush();
    current.push(chunk);
    currentSeconds += seconds;
    total += seconds;
  }
  if (truncated && (current.length > 0 || parts.length > 0)) {
    if (current.length === 0) {
      const last = parts.pop();
      if (last) {
        current = last.chunks;
        currentSeconds = last.estimatedSeconds;
      }
    }
    current.push(notice);
    currentSeconds += noticeSeconds;
    total += noticeSeconds;
  }
  flush();
  return { parts, estimatedSeconds: round1(total), truncated };
}
