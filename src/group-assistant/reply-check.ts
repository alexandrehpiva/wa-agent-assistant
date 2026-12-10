/**
 * Group reply output check: before posting, the daemon verifies only STRUCTURAL facts of the text, without
 * interpreting the language: links, e-mails and numbers of 4 or more digits (amounts, phones, areas, dates) must
 * appear in the context (history, files and routines) or in the research the run itself did (the text returned by
 * WebSearch and WebFetch and the addresses the model opened). What does not appear gets "[confirm]" next to it; file
 * paths and UUIDs are removed. With too many ungrounded facts, the whole reply is replaced by a fixed notice. A link
 * that came from the web research passes: the daemon sees the text the tool returned.
 */

import { t } from "../i18n/index.js";

export const ISSUE_KINDS = ["number", "url", "email", "leak"] as const;
export type IssueKind = (typeof ISSUE_KINDS)[number];

export interface ReplyIssue {
  kind: IssueKind;
  value: string;
}

/** Ungrounded facts beyond this: the reply is replaced by the fixed notice. */
export const MAX_MARKED_ISSUES = 4;
/** Numbers with fewer digits than this (rooms, floors, "2 spots") are not checked. */
export const MIN_CHECKED_DIGITS = 4;

/** Fixed reply that replaces the whole answer when too many facts have no source. */
export function ungroundedReply(): string {
  return t("groupAssistant.replyCheck.ungrounded");
}

const URL = /\bhttps?:\/\/[^\s<>"')]+|\bwww\.[^\s<>"')]+/gi;
const EMAIL = /\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g;
const NUMBER = /\d+(?:[.,:/h]\d+)*/g;
const LEAK_PATTERNS = [
  /\/(?:Users|home|private|tmp|var)\/[^\s]+/g,
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
];

function normalize(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036F]/g, "")
    .replace(/\s+/g, " ");
}

const digitsOf = (text: string): string => text.replace(/\D/g, "");
const trimUrl = (url: string): string => normalize(url).replace(/[.,;:!?]+$/, "");

export interface ReplyCheckInput {
  text: string;
  /** History, files and routines the daemon provided. */
  corpus: string;
  /** What the run's research brought (WebSearch/WebFetch text and the opened addresses). */
  research: string;
}

/** Does the address appear in what the run's research brought (or was it opened by it)? */
export function urlInResearch(url: string, research: string): boolean {
  return normalize(research).includes(trimUrl(url));
}

export function findUngrounded(input: ReplyCheckInput): ReplyIssue[] {
  const all = normalize(`${input.corpus}\n${input.research}`);
  const knownDigits = new Set(all.match(NUMBER)?.map(digitsOf) ?? []);
  const issues: ReplyIssue[] = [];
  const seen = new Set<string>();
  const add = (kind: IssueKind, value: string): void => {
    const key = `${kind}:${normalize(value)}`;
    if (seen.has(key)) return;
    seen.add(key);
    issues.push({ kind, value });
  };
  for (const m of input.text.matchAll(URL)) if (!all.includes(trimUrl(m[0]))) add("url", m[0]);
  for (const m of input.text.matchAll(EMAIL)) if (!all.includes(normalize(m[0]))) add("email", m[0]);
  const withoutLinks = input.text.replace(URL, " ").replace(EMAIL, " ");
  for (const m of withoutLinks.matchAll(NUMBER)) {
    const digits = digitsOf(m[0]);
    if (digits.length < MIN_CHECKED_DIGITS) continue;
    if (!knownDigits.has(digits)) add("number", m[0]);
  }
  // Every path and UUID in the reply, not just the first.
  for (const re of LEAK_PATTERNS) for (const m of input.text.matchAll(re)) add("leak", m[0]);
  return issues;
}

/** "[confirm]" right after the first occurrence of each ungrounded fact; a leak becomes "[removed]". */
export function markUngrounded(text: string, issues: readonly ReplyIssue[]): string {
  let out = text;
  for (const issue of issues) {
    if (issue.kind === "leak") {
      out = out.replaceAll(issue.value, t("groupAssistant.replyCheck.removedMarker"));
      continue;
    }
    const at = out.indexOf(issue.value);
    if (at >= 0) {
      const end = at + issue.value.length;
      out = `${out.slice(0, end)} ${t("groupAssistant.replyCheck.confirmMarker")}${out.slice(end)}`;
    }
  }
  return out;
}

export interface CheckedReply {
  text: string;
  issues: ReplyIssue[];
  /** The reply was replaced by the fixed notice (too many ungrounded facts). */
  replaced: boolean;
}

export function checkReply(input: ReplyCheckInput): CheckedReply {
  const issues = findUngrounded(input);
  const marked = issues.filter((i) => i.kind !== "leak");
  if (marked.length > MAX_MARKED_ISSUES) return { text: ungroundedReply(), issues, replaced: true };
  return { text: markUngrounded(input.text, issues), issues, replaced: false };
}
