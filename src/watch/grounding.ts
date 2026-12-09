/**
 * Deterministic verification of the suggestion. Before delivering to the owner, the daemon checks in the draft only
 * STRUCTURAL facts, which can be compared without interpreting language: numbers (by their digits, which covers
 * values, phone numbers, dates and times written with digits), links, e-mails, leaks through a file path or UUID,
 * and whether each source cited in `basis` exists in the pack. Whatever does not appear is marked "[confirm]" or
 * makes the draft be rewritten.
 *
 * There are no word lists (dates spelled out, statuses, capitalized names, "as an AI"): understanding the text is
 * the model's job, and the daemon does not pretend that a word regex is a check. The owner is told in the message
 * itself that only this was checked.
 */
import { t } from "../i18n/index.js";
import type { ContextPack } from "./context.js";

export const ISSUE_KINDS = ["number", "url", "email", "leak", "base"] as const;
export type IssueKind = (typeof ISSUE_KINDS)[number];

export interface GroundingIssue {
  kind: IssueKind;
  /** The part of the draft that has no basis (as it appears in the draft). */
  value: string;
}

export interface BaseEntry {
  excerpt: string;
  sources: string[];
}

export function normalize(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ");
}

function digitsOf(text: string): string {
  return text.replace(/\D/g, "");
}

const URL = /\bhttps?:\/\/[^\s<>"')]+|\bwww\.[^\s<>"')]+/gi;
const EMAIL = /\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g;
/** Number with separators (1.500,00; 14:30; 14h30; 12/12; 30%), with an optional R$ in front. */
const NUMBER = /(?:R\$\s?)?\d+(?:[.,:/h]\d+)*%?/gi;
/** Structural leak: local file path and UUID (session and run ids). */
const LEAK_PATTERNS = [
  /\/(?:Users|home|private|tmp|var)\/[^\s]+/,
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i,
];

export interface GroundingInput {
  text: string;
  pack: ContextPack;
  /** Owner texts that also count as a basis (watch instructions, labels, name). */
  ownerText: readonly string[];
}

function haystack(input: GroundingInput): string {
  const all = [...input.pack.items.map((i) => `${i.label} ${i.text}`), ...input.ownerText];
  return normalize(all.join("\n"));
}

/** The structural facts of the text that do not appear in the context. */
export function findUngrounded(input: GroundingInput): GroundingIssue[] {
  const all = haystack(input);
  const allDigitRuns = all.match(/\d+(?:[.,:/h]\d+)*/g)?.map(digitsOf) ?? [];
  const issues: GroundingIssue[] = [];
  const seen = new Set<string>();
  const add = (kind: IssueKind, value: string) => {
    const key = `${kind}:${normalize(value)}`;
    if (seen.has(key)) return;
    seen.add(key);
    issues.push({ kind, value });
  };
  const text = input.text;

  for (const m of text.matchAll(URL))
    if (!all.includes(normalize(m[0]).replace(/[.,;]+$/, ""))) add("url", m[0]);
  for (const m of text.matchAll(EMAIL)) if (!all.includes(normalize(m[0]))) add("email", m[0]);
  const withoutLinks = text.replace(URL, " ").replace(EMAIL, " ");
  for (const m of withoutLinks.matchAll(NUMBER)) {
    const digits = digitsOf(m[0]);
    if (digits === "") continue;
    // The number must exist as a number in the context (same digits, with or without separators).
    if (!allDigitRuns.some((d) => d === digits)) add("number", m[0].trim());
  }
  for (const re of LEAK_PATTERNS) {
    const m = re.exec(text);
    if (m) add("leak", m[0]);
  }
  return issues;
}

/** Basis entries that cite a source that does not exist in the pack. */
export function invalidBases(base: readonly BaseEntry[], pack: ContextPack): GroundingIssue[] {
  const ids = new Set(pack.items.map((i) => i.id));
  ids.add("I");
  const out: GroundingIssue[] = [];
  for (const b of base) {
    const bad = b.sources.filter((f) => !ids.has(f.trim().toUpperCase()));
    if (b.sources.length === 0 || bad.length > 0) out.push({ kind: "base", value: b.excerpt.slice(0, 80) });
  }
  return out;
}

/** Marks "[confirm]" right after the first occurrence of each fact without a basis. A leak is removed. */
export function markUngrounded(text: string, issues: readonly GroundingIssue[]): string {
  let out = text;
  for (const issue of issues) {
    if (issue.kind === "base") continue;
    if (issue.kind === "leak") {
      out = out.replace(issue.value, t("watch.grounding.removedMark"));
      continue;
    }
    const at = out.indexOf(issue.value);
    if (at >= 0)
      out = `${out.slice(0, at + issue.value.length)}${t("watch.grounding.confirmMark")}${out.slice(at + issue.value.length)}`;
  }
  return out;
}
