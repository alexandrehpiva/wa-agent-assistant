/**
 * Work request on Teams: deciding whether the messages of a burst ask the owner for work is the MODEL's JUDGMENT,
 * never a word list. A dedicated `watch_fire` run (tainted, no tools, like the reply suggestion) reads the messages
 * marked as third-party content and the owner's instructions for the watch, and returns only a JSON object. The
 * daemon checks the STRUCTURE (strict zod), never the language: invalid output or a failed run count as "could not
 * evaluate" and nothing is forwarded.
 */
import { z } from "zod";
import { neutralize } from "../../agent/prompt.js";
import { isoLocal } from "../../core/text.js";
import { t } from "../../i18n/index.js";
import type { SuggestRunner } from "../suggest.js";
import { thirdPartyText } from "../text.js";
import type { WatchJob, WatchTarget } from "../types.js";
import type { TeamsMessageView } from "./contract.js";

/** Cap of the request summary written by the model (derived from third parties: it goes only as marked data). */
export const MAX_TASK_CHARS = 300;
/** Messages of the burst that the evaluation reads (the most recent), each one truncated as in the notice. */
const MAX_MESSAGES = 8;
const MAX_MESSAGE_CHARS = 600;
const MAX_AUTHOR_CHARS = 60;

/** Output required from the model: exactly these three fields, with these types. */
export const workRequestVerdictSchema = z
  .strictObject({
    asksForWork: z.boolean(),
    task: z.string().max(MAX_TASK_CHARS),
    needsOwnerDecision: z.boolean(),
  })
  .refine((v) => !v.asksForWork || v.task.trim() !== "", { message: "task is required when asksForWork" });

export type WorkRequestVerdict = z.infer<typeof workRequestVerdictSchema>;

/**
 * Cap of the evaluation (a run without tools). When it expires, the runner cancels the run and the outcome is
 * `unavailable` (one line to the owner, nothing forwarded); the `suggest_reply` suggestion, which waits for the
 * evaluation, is never delayed by more than this.
 */
export const WORK_REQUEST_TIMEOUT_MS = 60_000;

/** Outcome of the evaluation, already decided by the structure of the output. */
export type WorkClassification =
  | { kind: "work"; task: string; runId: string | null }
  | { kind: "needs_owner"; task: string; runId: string | null }
  | { kind: "no_work"; runId: string | null }
  | { kind: "unavailable"; runId: string | null };

/** Rules of the evaluation prompt (in the current language: the model reads them in the language of the owner). */
export function workRequestRules(): string {
  return [
    t("watchTeams.forwardClassify.rules.reads"),
    t("watchTeams.forwardClassify.rules.untrustedContext"),
    t("watchTeams.forwardClassify.rules.ownerInstructions"),
    t("watchTeams.forwardClassify.rules.asksForWork"),
    t("watchTeams.forwardClassify.rules.needsOwnerDecision"),
    t("watchTeams.forwardClassify.rules.taskLanguage"),
    t("watchTeams.forwardClassify.rules.answerFormat"),
  ].join("\n");
}

/** Evaluation prompt: rules, the watch (owner's text, trusted) and the messages (third-party data, sanitized). */
export function buildWorkRequestPrompt(
  job: WatchJob,
  target: WatchTarget,
  messages: readonly TeamsMessageView[],
): string {
  const theirs = messages
    .filter((m) => !m.fromSelf)
    .sort((a, b) => a.at - b.at)
    .slice(-MAX_MESSAGES);
  const items = theirs.map((m, i) => {
    const author = JSON.stringify(thirdPartyText(m.author ?? "", MAX_AUTHOR_CHARS) || "unknown author");
    const at = isoLocal(m.at);
    return `[M${i + 1}] ${author}, ${at}:\n${JSON.stringify(thirdPartyText(m.text, MAX_MESSAGE_CHARS))}`;
  });
  return [
    workRequestRules(),
    "<watch_job>",
    t("watchTeams.forwardClassify.prompt.name", { name: neutralize(job.name) }),
    target.kind === "group"
      ? t("watchTeams.forwardClassify.prompt.chatGroup", { label: neutralize(target.label) })
      : t("watchTeams.forwardClassify.prompt.chatPerson", { label: neutralize(target.label) }),
    job.instructions.trim()
      ? t("watchTeams.forwardClassify.prompt.instructions", { instructions: neutralize(job.instructions) })
      : t("watchTeams.forwardClassify.prompt.noInstructions"),
    "</watch_job>",
    "<watch_context>",
    ...items,
    "</watch_context>",
  ].join("\n");
}

/**
 * Strict JSON: the whole text is the object (accepts only a surrounding markdown code fence, which some models add).
 * `null` when it is not JSON or does not have exactly the requested shape.
 */
export function parseWorkRequestVerdict(text: string): WorkRequestVerdict | null {
  let body = text.trim();
  if (body.startsWith("```")) {
    const firstBreak = body.indexOf("\n");
    if (firstBreak < 0 || !body.endsWith("```")) return null;
    body = body.slice(firstBreak + 1, -3).trim();
  }
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return null;
  }
  const parsed = workRequestVerdictSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** Runs the evaluation once; never rejects (a failure becomes `unavailable`). */
export async function classifyWorkRequest(input: {
  job: WatchJob;
  target: WatchTarget;
  messages: readonly TeamsMessageView[];
  runner: SuggestRunner;
  /** Cap of the evaluation; absent = `WORK_REQUEST_TIMEOUT_MS`. */
  timeoutMs?: number;
}): Promise<WorkClassification> {
  const timeoutMs = input.timeoutMs ?? WORK_REQUEST_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The daemon's runner cancels the run at the cap; the race guarantees the cap even with a runner that does not cancel.
  const expired = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
    timer.unref?.();
  });
  let out: { ok: boolean; text: string; runId: string | null } | "timeout";
  try {
    out = await Promise.race([
      input.runner.run(buildWorkRequestPrompt(input.job, input.target, input.messages), { timeoutMs }),
      expired,
    ]);
  } catch {
    return { kind: "unavailable", runId: null };
  } finally {
    clearTimeout(timer);
  }
  if (out === "timeout") return { kind: "unavailable", runId: null };
  if (!out.ok) return { kind: "unavailable", runId: out.runId };
  const verdict = parseWorkRequestVerdict(out.text);
  if (!verdict) return { kind: "unavailable", runId: out.runId };
  if (!verdict.asksForWork) return { kind: "no_work", runId: out.runId };
  const task = verdict.task.trim();
  if (verdict.needsOwnerDecision) return { kind: "needs_owner", task, runId: out.runId };
  return { kind: "work", task, runId: out.runId };
}
