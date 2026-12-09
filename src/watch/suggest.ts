/**
 * Reply suggestion grounded in context. The writer is a run of the assistant itself in the daemon, marked as
 * tainted (it read third parties), with NO tools: everything it may use is in the context pack the daemon built.
 * The output is a mandatory JSON object ({summary, draft, basis, gaps, confidence}: the wire keys of the model
 * contract, mapped to English fields on parse); the daemon checks the structural facts of the draft (numbers, links,
 * e-mails, leaks, cited sources) against the same pack (`grounding.ts`), asks again once if a basis is missing and,
 * if it is still missing, delivers it with "[confirm]" (few facts) or only the fixed notice saying it could not
 * suggest safely. The rest of the text is the model's, and the message tells the owner so. The only output is the
 * owner's own chat; there is no sending to third parties in this module.
 */
import { neutralize } from "../agent/prompt.js";
import { t } from "../i18n/index.js";
import type { ContextPack } from "./context.js";
import {
  type BaseEntry,
  findUngrounded,
  type GroundingIssue,
  invalidBases,
  markUngrounded,
} from "./grounding.js";
import { burstNotice, digestNotice, safe, watchHeader } from "./text.js";
import type { ChatBurst, WatchJob, WatchTarget } from "./types.js";

export const CONFIDENCE_LEVELS = ["high", "medium", "low"] as const;
export type Confidence = (typeof CONFIDENCE_LEVELS)[number];

export interface Suggestion {
  summary: string;
  draft: string;
  basis: BaseEntry[];
  gaps: string[];
  confidence: Confidence;
}

/** Facts without a basis that still allow delivering the marked draft (above this, only the fixed notice). */
export const MAX_MARKED_ISSUES = 3;
const MAX_DRAFT_CHARS = 1500;
const MAX_SUMMARY_CHARS = 600;

export interface SuggestRunner {
  /** Runs the model with the prompt and returns the final text (without delivering it to the owner). */
  run(
    prompt: string,
    /** Run cap; once exceeded, the runner cancels the run and returns `ok: false`. Absent = no cap. */
    options?: { timeoutMs?: number },
  ): Promise<{ ok: boolean; text: string; runId: string | null }>;
}

export type SuggestOutcome =
  | {
      kind: "suggested";
      message: string;
      /** The draft as it appears in the message (with "[confirm]" on facts without a basis): what the Teams card shows. */
      draft: string;
      runIds: string[];
      issues: GroundingIssue[];
    }
  | {
      kind: "fallback";
      message: string;
      runIds: string[];
      reason: "invalid_output" | "ungrounded" | "run_failed";
    };

export function suggestRules(): string {
  return [
    t("watch.suggest.rules.role"),
    t("watch.suggest.rules.data"),
    t("watch.suggest.rules.language"),
    t("watch.suggest.rules.facts"),
    t("watch.suggest.rules.basis"),
    t("watch.suggest.rules.approved"),
    t("watch.suggest.rules.internals"),
    t("watch.suggest.rules.json"),
  ].join("\n");
}

/** Prompt of the run: rules, the watch (owner text, trusted) and the context (data). */
export function buildSuggestPrompt(
  job: WatchJob,
  target: WatchTarget,
  pack: ContextPack,
  feedback: string | null,
  mode: "reply" | "digest" = "reply",
): string {
  const digest = mode === "digest";
  const items = pack.items.map((i) => {
    const mark = i.inBurst
      ? digest
        ? t("watch.suggest.prompt.inPeriod")
        : t("watch.suggest.prompt.messageToAnswer")
      : "";
    return `[${i.id}] ${neutralize(i.label)}${mark}:\n${neutralize(i.text)}`;
  });
  const parts = [
    digest ? summaryRules() : suggestRules(),
    "<watch_job>",
    t("watch.suggest.prompt.nameLine", { name: neutralize(job.name) }),
    t("watch.suggest.prompt.chatLine", {
      label: neutralize(target.label),
      kind:
        target.kind === "group" ? t("watch.suggest.prompt.kindGroup") : t("watch.suggest.prompt.kindPerson"),
    }),
    t("watch.suggest.prompt.ownerInstructions", {
      instructions: job.instructions.trim() ? neutralize(job.instructions) : t("watch.suggest.prompt.none"),
    }),
    "</watch_job>",
    "<watch_context>",
    ...items,
    "</watch_context>",
    digest
      ? t("watch.suggest.prompt.summarizeIds", {
          ids: pack.burstIds.join(", ") || t("watch.suggest.prompt.none"),
        })
      : t("watch.suggest.prompt.answerIds", {
          ids: pack.burstIds.join(", ") || t("watch.suggest.prompt.latestOnes"),
        }),
  ];
  if (pack.lowConfidence.length > 0) {
    parts.push(t("watch.suggest.prompt.lowAudio", { ids: pack.lowConfidence.join(", ") }));
  }
  if (feedback) parts.push(feedback);
  return parts.join("\n");
}

function firstJsonObject(text: string): unknown {
  const stripped = text.replace(/```(?:json)?/gi, "");
  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(stripped.slice(start, end + 1));
  } catch {
    return null;
  }
}

/** Reads the structured output; `null` when a required field is missing or a type is wrong. */
export function parseSuggestion(text: string): Suggestion | null {
  const raw = firstJsonObject(text) as Record<string, unknown> | null;
  if (!raw || typeof raw !== "object") return null;
  const draft = typeof raw.draft === "string" ? raw.draft.trim() : "";
  const summary = typeof raw.summary === "string" ? raw.summary.trim() : "";
  if (draft === "" || summary === "") return null;
  const basis: BaseEntry[] = Array.isArray(raw.basis)
    ? raw.basis
        .filter((b): b is Record<string, unknown> => typeof b === "object" && b !== null)
        .map((b) => ({
          excerpt: typeof b.excerpt === "string" ? b.excerpt : "",
          sources: Array.isArray(b.sources)
            ? b.sources.filter((f): f is string => typeof f === "string")
            : [],
        }))
    : [];
  const gaps = Array.isArray(raw.gaps)
    ? raw.gaps.filter((l): l is string => typeof l === "string" && l.trim() !== "").map((l) => l.trim())
    : [];
  const level = typeof raw.confidence === "string" ? raw.confidence.trim().toLowerCase() : "";
  const confidence = CONFIDENCE_LEVELS.find((c) => c === level) ?? "low";
  return {
    summary: summary.slice(0, MAX_SUMMARY_CHARS),
    draft: draft.slice(0, MAX_DRAFT_CHARS),
    basis,
    gaps: gaps.slice(0, 6),
    confidence,
  };
}

interface Checked {
  suggestion: Suggestion;
  draftIssues: GroundingIssue[];
  summaryIssues: GroundingIssue[];
  baseIssues: GroundingIssue[];
}

function check(s: Suggestion, pack: ContextPack, ownerText: readonly string[]): Checked {
  return {
    suggestion: s,
    draftIssues: findUngrounded({ text: s.draft, pack, ownerText }),
    summaryIssues: findUngrounded({ text: s.summary, pack, ownerText }),
    baseIssues: invalidBases(s.basis, pack),
  };
}

function feedbackFor(c: Checked): string {
  const lines = [
    t("watch.suggest.feedback.rejected"),
    ...c.draftIssues.map((i) =>
      t("watch.suggest.feedback.draftIssue", { value: neutralize(i.value), kind: i.kind }),
    ),
    ...c.summaryIssues.map((i) =>
      t("watch.suggest.feedback.summaryIssue", { value: neutralize(i.value), kind: i.kind }),
    ),
    ...c.baseIssues.map((i) => t("watch.suggest.feedback.baseIssue", { value: neutralize(i.value) })),
  ];
  return lines.join("\n");
}

function labelOf(pack: ContextPack, id: string): string {
  const item = pack.items.find((i) => i.id === id.trim().toUpperCase());
  if (id.trim().toUpperCase() === "I") return t("watch.suggest.label.instructions");
  return item ? `${item.id} (${item.label})` : id;
}

/** The owner knows exactly what the daemon checked (only the structural part) and what is the model's. */
export function checkedNote(): string {
  return t("watch.suggest.checkedNote");
}

function confidenceLabel(level: Confidence): string {
  switch (level) {
    case "high":
      return t("watch.suggest.confidence.high");
    case "medium":
      return t("watch.suggest.confidence.medium");
    case "low":
      return t("watch.suggest.confidence.low");
  }
}

/** The message to the owner: what arrived, the draft, the basis, what is missing and the confidence, candidly. */
export function formatSuggestion(
  job: WatchJob,
  target: WatchTarget,
  burst: ChatBurst,
  pack: ContextPack,
  c: Checked,
  now: number,
  notice?: string,
): string {
  const s = c.suggestion;
  const marked = c.draftIssues.length > 0 || c.summaryIssues.length > 0;
  const sources = [...new Set(s.basis.flatMap((b) => b.sources.map((f) => f.trim().toUpperCase())))];
  const missing = [
    ...s.gaps,
    ...c.draftIssues
      .filter((i) => i.kind !== "leak")
      .map((i) => t("watch.suggest.out.missingFact", { value: i.value })),
  ];
  const lines = [
    notice ?? burstNotice(job, target, burst, now),
    "",
    t("watch.suggest.out.whatArrived", { summary: markUngrounded(s.summary, c.summaryIssues) }),
    "",
    t("watch.suggest.out.suggestedReply"),
    markUngrounded(s.draft, c.draftIssues),
    "",
    t("watch.suggest.out.basedOn", {
      sources:
        sources.length > 0
          ? sources.map((id) => labelOf(pack, id)).join("; ")
          : t("watch.suggest.out.basedOnNothing"),
    }),
  ];
  if (missing.length > 0) lines.push(t("watch.suggest.out.unknown", { missing: missing.join("; ") }));
  if (pack.lowConfidence.length > 0)
    lines.push(t("watch.suggest.out.lowAudio", { ids: pack.lowConfidence.join(", ") }));
  lines.push(t("watch.suggest.out.confidence", { level: confidenceLabel(marked ? "low" : s.confidence) }));
  if (marked) lines.push(t("watch.suggest.out.confirmLegend"));
  lines.push(checkedNote());
  return lines.join("\n");
}

function fallbackMessage(
  job: WatchJob,
  target: WatchTarget,
  burst: ChatBurst,
  now: number,
  why: string,
  notice?: string,
): string {
  return `${notice ?? burstNotice(job, target, burst, now)}\n${t("watch.suggest.fallback.suggest", { header: watchHeader(job), why, label: safe(target.label) })}`;
}

/**
 * The owner's adjustment to a Teams draft: the previous draft (model output, data) and the owner's words (trusted:
 * they come from the owner in their own chat), which also count as their source in the check.
 */
export interface DraftAdjustment {
  previousDraft: string;
  instruction: string;
}

function adjustmentBlock(adjustment: DraftAdjustment): string {
  return [
    t("watch.suggest.adjustment.lead"),
    "<previous_draft>",
    neutralize(adjustment.previousDraft),
    "</previous_draft>",
    t("watch.suggest.adjustment.owner"),
    neutralize(adjustment.instruction),
    "</owner_adjustment>",
  ].join("\n");
}

/**
 * Suggestion pipeline: up to two runs. The second only happens if the first came without valid JSON or with a fact
 * without a basis, and it gives the model the exact list of what was missing.
 */
export async function suggestReply(input: {
  job: WatchJob;
  target: WatchTarget;
  burst: ChatBurst;
  pack: ContextPack;
  runner: SuggestRunner;
  now: () => number;
  /** Message header in place of the WhatsApp notice (the Teams notice with the messages). */
  notice?: string;
  /** Draft rewritten with the owner's adjustment. */
  adjustment?: DraftAdjustment;
}): Promise<SuggestOutcome> {
  const { job, target, burst, pack, runner, notice, adjustment } = input;
  const ownerText = [
    job.instructions,
    job.name,
    target.label,
    ...(adjustment ? [adjustment.instruction] : []),
  ];
  const runIds: string[] = [];
  let feedback: string | null = null;
  let last: Checked | null = null;
  const fallback = (why: string) => fallbackMessage(job, target, burst, input.now(), why, notice);
  const format = (c: Checked) => formatSuggestion(job, target, burst, pack, c, input.now(), notice);
  for (let attempt = 0; attempt < 2; attempt++) {
    const extra = [adjustment ? adjustmentBlock(adjustment) : null, feedback].filter(
      (p): p is string => p !== null,
    );
    const out = await runner.run(
      buildSuggestPrompt(job, target, pack, extra.length > 0 ? extra.join("\n") : null),
    );
    if (out.runId) runIds.push(out.runId);
    if (!out.ok) {
      return {
        kind: "fallback",
        message: fallback(t("watch.suggest.why.runFailed")),
        runIds,
        reason: "run_failed",
      };
    }
    const parsed = parseSuggestion(out.text);
    if (!parsed) {
      feedback = t("watch.suggest.feedback.notJsonSuggest");
      continue;
    }
    last = check(parsed, pack, ownerText);
    const issues = last.draftIssues.length + last.summaryIssues.length + last.baseIssues.length;
    if (issues === 0) {
      return {
        kind: "suggested",
        message: format(last),
        draft: markUngrounded(last.suggestion.draft, last.draftIssues),
        runIds,
        issues: [],
      };
    }
    feedback = feedbackFor(last);
  }
  if (last === null) {
    return {
      kind: "fallback",
      message: fallback(t("watch.suggest.why.notExpected")),
      runIds,
      reason: "invalid_output",
    };
  }
  const factual = last.draftIssues.length + last.summaryIssues.length;
  if (factual <= MAX_MARKED_ISSUES && last.draftIssues.every((i) => i.kind !== "leak")) {
    // A basis citing a nonexistent id alone does not block it: the facts were checked directly against the context.
    return {
      kind: "suggested",
      message: format(last),
      draft: markUngrounded(last.suggestion.draft, last.draftIssues),
      runIds,
      issues: [...last.draftIssues, ...last.summaryIssues],
    };
  }
  return {
    kind: "fallback",
    message: fallback(t("watch.suggest.why.ungroundedDraft")),
    runIds,
    reason: "ungrounded",
  };
}

// ---- scheduled summary ----------------------------------------------------------------

export function summaryRules(): string {
  return [
    t("watch.suggest.summary.role"),
    t("watch.suggest.summary.data"),
    t("watch.suggest.summary.language"),
    t("watch.suggest.summary.numbers"),
    t("watch.suggest.summary.basis"),
    t("watch.suggest.summary.pending"),
    t("watch.suggest.summary.json"),
  ].join("\n");
}

export interface DigestSummary {
  summary: string;
  pending: string[];
  basis: BaseEntry[];
  gaps: string[];
  confidence: Confidence;
}

const MAX_DIGEST_CHARS = 1500;

export function parseDigest(text: string): DigestSummary | null {
  const raw = firstJsonObject(text) as Record<string, unknown> | null;
  if (!raw || typeof raw !== "object") return null;
  const summary = typeof raw.summary === "string" ? raw.summary.trim() : "";
  if (summary === "") return null;
  // Reuses the reading of basis, gaps and confidence from the suggestion.
  const common = parseSuggestion(JSON.stringify({ ...raw, draft: "-", summary: "-" }));
  const pending = Array.isArray(raw.pending)
    ? raw.pending.filter((l): l is string => typeof l === "string" && l.trim() !== "").map((l) => l.trim())
    : [];
  return {
    summary: summary.slice(0, MAX_DIGEST_CHARS),
    pending: pending.slice(0, 8),
    basis: common?.basis ?? [],
    gaps: common?.gaps ?? [],
    confidence: common?.confidence ?? "low",
  };
}

export type DigestOutcome =
  | { kind: "summarized"; message: string; runIds: string[]; issues: GroundingIssue[] }
  | {
      kind: "fallback";
      message: string;
      runIds: string[];
      reason: "invalid_output" | "ungrounded" | "run_failed";
    };

function formatDigest(
  job: WatchJob,
  target: WatchTarget,
  burst: ChatBurst,
  pack: ContextPack,
  d: DigestSummary,
  issues: GroundingIssue[],
  now: number,
): string {
  const sources = [...new Set(d.basis.flatMap((b) => b.sources.map((f) => f.trim().toUpperCase())))];
  const marked = issues.length > 0;
  const lines = [digestNotice(job, target, burst, now), "", markUngrounded(d.summary, issues)];
  if (d.pending.length > 0) {
    lines.push(
      "",
      t("watch.suggest.out.waitingForYou", {
        items: d.pending.map((p) => markUngrounded(p, issues)).join("; "),
      }),
    );
  }
  lines.push(
    "",
    t("watch.suggest.out.basedOn", {
      sources:
        sources.length > 0
          ? sources.map((id) => labelOf(pack, id)).join("; ")
          : t("watch.suggest.out.basedOnPeriod"),
    }),
  );
  if (d.gaps.length > 0) lines.push(t("watch.suggest.out.unknown", { missing: d.gaps.join("; ") }));
  if (pack.truncated) lines.push(t("watch.suggest.out.digestTruncated"));
  if (pack.lowConfidence.length > 0)
    lines.push(t("watch.suggest.out.lowAudio", { ids: pack.lowConfidence.join(", ") }));
  lines.push(t("watch.suggest.out.confidence", { level: confidenceLabel(marked ? "low" : d.confidence) }));
  if (marked) lines.push(t("watch.suggest.out.digestLegend"));
  lines.push(checkedNote());
  return lines.join("\n");
}

/** Scheduled summary: same discipline as the suggestion (JSON, check, one retry, fixed notice). */
export async function summarizeChat(input: {
  job: WatchJob;
  target: WatchTarget;
  burst: ChatBurst;
  pack: ContextPack;
  runner: SuggestRunner;
  now: () => number;
}): Promise<DigestOutcome> {
  const { job, target, burst, pack, runner } = input;
  const ownerText = [job.instructions, job.name, target.label];
  const runIds: string[] = [];
  const fallback = (why: string, reason: "invalid_output" | "ungrounded" | "run_failed"): DigestOutcome => ({
    kind: "fallback",
    message: `${digestNotice(job, target, burst, input.now())}\n${t("watch.suggest.fallback.digest", { header: watchHeader(job), why })}`,
    runIds,
    reason,
  });
  let feedback: string | null = null;
  let last: { d: DigestSummary; issues: GroundingIssue[] } | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const out = await runner.run(buildSuggestPrompt(job, target, pack, feedback, "digest"));
    if (out.runId) runIds.push(out.runId);
    if (!out.ok) return fallback(t("watch.suggest.why.runFailed"), "run_failed");
    const d = parseDigest(out.text);
    if (!d) {
      feedback = t("watch.suggest.feedback.notJsonDigest");
      continue;
    }
    const text = [d.summary, ...d.pending].join("\n");
    const issues = findUngrounded({ text, pack, ownerText });
    const baseIssues = invalidBases(d.basis, pack);
    last = { d, issues };
    if (issues.length === 0 && baseIssues.length === 0) {
      return {
        kind: "summarized",
        message: formatDigest(job, target, burst, pack, d, [], input.now()),
        runIds,
        issues,
      };
    }
    feedback = [
      t("watch.suggest.feedback.rejected"),
      ...issues.map((i) =>
        t("watch.suggest.feedback.summaryIssueRemove", { value: neutralize(i.value), kind: i.kind }),
      ),
      ...baseIssues.map((i) => t("watch.suggest.feedback.baseIssue", { value: neutralize(i.value) })),
    ].join("\n");
  }
  if (last === null) return fallback(t("watch.suggest.why.notExpected"), "invalid_output");
  // A basis citing a nonexistent id alone does not block it (as in the suggestion): the facts were checked directly against the context.
  if (last.issues.length <= MAX_MARKED_ISSUES && last.issues.every((i) => i.kind !== "leak")) {
    return {
      kind: "summarized",
      message: formatDigest(job, target, burst, pack, last.d, last.issues, input.now()),
      runIds,
      issues: last.issues,
    };
  }
  return fallback(t("watch.suggest.why.ungroundedSummary"), "ungrounded");
}
