/**
 * Port for the owner-facing approval notices (late reply and daemon restart).
 *
 * The production texts come from the templates in `prompts.ts` (phrase pool, deterministic pick by request id,
 * human voice). This file only holds the INTERFACE and a default set with placeholders (`{ago}`, `{action}`,
 * `{count}`) so the notices work and can be tested on their own. The texts never come from the model, and
 * nothing here mentions a code, a token or the tool input.
 */

export type LateReplyEnd = "expired" | "orphaned" | "cancelled" | "run_ended";

export interface LateReplyInfo {
  /** What the owner answered after the deadline. */
  verb: "yes" | "no";
  /** How the request ended. */
  end: LateReplyEnd;
  /** Time since the request was made. */
  elapsedMs: number;
  /** Request summary built by the daemon (already redacted); may be empty. */
  summary: string;
}

export interface RestartNoticeInfo {
  count: number;
}

/** The text templates the notices use. */
export interface ApprovalNoticeTexts {
  lateReply(info: LateReplyInfo): string;
  restart(info: RestartNoticeInfo): string;
}

export function fillTemplate(template: string, tokens: Readonly<Record<string, string>>): string {
  return template.replace(/\{(\w+)\}/g, (whole, key: string) => tokens[key] ?? whole);
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** "about 40 minutes ago", "almost an hour ago", "about 3 hours ago", "yesterday". */
export function humanElapsed(ms: number): string {
  const elapsed = Math.max(0, ms);
  if (elapsed < 2 * MINUTE) return "just now";
  if (elapsed < 50 * MINUTE) return `about ${Math.round(elapsed / (5 * MINUTE)) * 5 || 5} minutes ago`;
  if (elapsed < 80 * MINUTE) return "almost an hour ago";
  if (elapsed < 22 * HOUR) return `about ${Math.round(elapsed / HOUR)} hours ago`;
  if (elapsed < 48 * HOUR) return "yesterday";
  return `about ${Math.round(elapsed / (24 * HOUR))} days ago`;
}

/** Cuts at the limit without splitting a word and without trailing whitespace. */
export function truncateAtWord(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, Math.max(1, max - 3));
  const space = cut.lastIndexOf(" ");
  return `${(space > 0 ? cut.slice(0, space) : cut).trimEnd()}...`;
}

const LATE_YES =
  "It has been a while ({ago}) since I asked you about this: {action}. Since the deadline has passed, I did nothing. If you still want it, ask me again.";
const LATE_YES_NO_SUMMARY =
  "It has been a while ({ago}) since I asked you about that. Since the deadline has passed, I did nothing. If you still want it, ask me again.";
const LATE_NO = "Alright, I dropped it.";
const RESTART =
  "I restarted while {count} thing(s) were waiting for your answer, so I did none of them. If you still want them, ask me again.";

/** Default set of notices (one sentence per situation); `prompts.ts` provides the production templates. */
export const placeholderNoticeTexts: ApprovalNoticeTexts = {
  lateReply(info) {
    if (info.verb === "no") return LATE_NO;
    const action = truncateAtWord(info.summary, 120);
    return fillTemplate(action ? LATE_YES : LATE_YES_NO_SUMMARY, {
      ago: humanElapsed(info.elapsedMs),
      action,
    });
  },
  restart(info) {
    return fillTemplate(RESTART, { count: String(info.count) });
  },
};
