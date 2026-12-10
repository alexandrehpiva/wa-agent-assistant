/**
 * Port for the owner-facing approval notices (late reply and daemon restart).
 *
 * The production texts come from the templates in `prompts.ts` (phrase pool, deterministic pick by request id,
 * human voice). This file only holds the INTERFACE and a default set with placeholders (`{ago}`, `{action}`,
 * `{count}`) so the notices work and can be tested on their own. The texts never come from the model, and
 * nothing here mentions a code, a token or the tool input.
 */
import { t } from "../../i18n/index.js";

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
  if (elapsed < 2 * MINUTE) return t("approvalsCards.noticeTexts.elapsed.justNow");
  if (elapsed < 50 * MINUTE)
    return t("approvalsCards.noticeTexts.elapsed.aboutMinutesAgo", {
      minutes: Math.round(elapsed / (5 * MINUTE)) * 5 || 5,
    });
  if (elapsed < 80 * MINUTE) return t("approvalsCards.noticeTexts.elapsed.almostAnHourAgo");
  if (elapsed < 22 * HOUR)
    return t("approvalsCards.noticeTexts.elapsed.aboutHoursAgo", { hours: Math.round(elapsed / HOUR) });
  if (elapsed < 48 * HOUR) return t("approvalsCards.noticeTexts.elapsed.yesterday");
  return t("approvalsCards.noticeTexts.elapsed.aboutDaysAgo", { days: Math.round(elapsed / (24 * HOUR)) });
}

/** Cuts at the limit without splitting a word and without trailing whitespace. */
export function truncateAtWord(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, Math.max(1, max - 3));
  const space = cut.lastIndexOf(" ");
  return `${(space > 0 ? cut.slice(0, space) : cut).trimEnd()}...`;
}

/** Default set of notices (one sentence per situation); `prompts.ts` provides the production templates. */
export const placeholderNoticeTexts: ApprovalNoticeTexts = {
  lateReply(info) {
    if (info.verb === "no") return t("approvalsCards.noticeTexts.lateNo");
    const action = truncateAtWord(info.summary, 120);
    const ago = humanElapsed(info.elapsedMs);
    return action
      ? t("approvalsCards.noticeTexts.lateYes", { ago, action })
      : t("approvalsCards.noticeTexts.lateYesNoSummary", { ago });
  },
  restart(info) {
    return t("approvalsCards.noticeTexts.restart", { count: info.count });
  },
};
