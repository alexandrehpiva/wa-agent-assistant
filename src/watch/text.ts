/**
 * Fixed watch texts sent to the owner, built by the daemon without a model. They never carry the text of
 * third-party messages: only the label the owner chose, counts and times. Phone numbers are always masked.
 * The single exception is `teamsBurstNotice`, which carries the author and text of Teams messages, read at
 * trigger time and only kept in memory, marked as third-party content.
 */
import { formatLocal } from "../agent/daemon-state.js";
import { t, tn } from "../i18n/index.js";
import type { TeamsMessageView, TeamsSourceNotice } from "./teams/contract.js";
import type { ChatBurst, WatchJob, WatchTarget } from "./types.js";
import { describeWindow } from "./window.js";

/** Header of every watch message. */
export function watchHeader(job: Pick<WatchJob, "name">): string {
  return t("watch.text.header", { name: safe(job.name) });
}

/** No prompt markup and no line breaks in a label. */
export function safe(text: string): string {
  return text
    .replace(/[<>"\n\r]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** "55 11 ****-1234": country, area code and the last 4 digits; the rest hidden. Group and number-less JID: "group". */
export function maskPhone(jidOrPhone: string): string {
  const digits = jidOrPhone.split("@")[0]?.replace(/\D/g, "") ?? "";
  if (jidOrPhone.endsWith("@g.us")) return t("watch.text.groupJid");
  if (digits.length < 8) return t("watch.text.hiddenNumber");
  const last = digits.slice(-4);
  if (digits.startsWith("55") && digits.length >= 12) return `55 ${digits.slice(2, 4)} ****-${last}`;
  return `+${digits.slice(0, Math.min(3, digits.length - 4))} ****-${last}`;
}

function span(burst: ChatBurst, now: number): string {
  const from = formatLocal(burst.firstAt, now);
  const to = formatLocal(burst.lastAt, now);
  return from === to ? t("watch.text.spanAt", { time: from }) : t("watch.text.spanRange", { from, to });
}

/** Fixed notice for a burst (the `notify` action and the suggestion fallback). */
export function burstNotice(job: WatchJob, target: WatchTarget, burst: ChatBurst, now: number): string {
  const waited = Math.max(1, Math.round((now - burst.firstAt) / 60_000));
  const args = {
    header: watchHeader(job),
    label: safe(target.label),
    messages: tn("watch.text.messageCount", burst.count),
    span: span(burst, now),
    waited: tn("watch.text.minuteCount", waited),
  };
  const lines = [
    target.kind === "group" ? t("watch.text.burstGroup", args) : t("watch.text.burstPerson", args),
  ];
  if (burst.deferred) lines.push(t("watch.text.heldForWindow", { window: describeWindow(job.activeWindow) }));
  return lines.join("\n");
}

/** Header of the scheduled digest: how many messages and from when to when, without their text. */
export function digestNotice(job: WatchJob, target: WatchTarget, burst: ChatBurst, now: number): string {
  const args = {
    header: watchHeader(job),
    label: safe(target.label),
    messages: tn("watch.text.messageCount", burst.count),
    span: span(burst, now),
  };
  return target.kind === "group" ? t("watch.text.digestGroup", args) : t("watch.text.digestPerson", args);
}

/** One summary for the bursts that came due while the daemon was away (never one notice per burst). */
export function staleSummary(
  items: readonly { job: WatchJob; target: WatchTarget; burst: ChatBurst }[],
  now: number,
  reason: "offline" | "outside_window",
): string {
  const lines = [reason === "offline" ? t("watch.text.staleOffline") : t("watch.text.staleOutsideWindow")];
  for (const { job, target, burst } of items) {
    lines.push(
      `- ${t("watch.text.staleItem", {
        name: safe(job.name),
        label: safe(target.label),
        messages: tn("watch.text.messageCount", burst.count),
        span: span(burst, now),
      })}`,
    );
  }
  lines.push(t("watch.text.staleNoSuggestions"));
  return lines.join("\n");
}

export function limitNotice(job: WatchJob, perHour: boolean): string {
  return perHour
    ? t("watch.text.limitPerHour", { header: watchHeader(job), max: job.maxPerHour })
    : t("watch.text.limitPerDay", { header: watchHeader(job), max: job.maxPerDay });
}

export function pausedByFailuresNotice(job: WatchJob, failures: number): string {
  return t("watch.text.pausedByFailures", { header: watchHeader(job), failures, name: safe(job.name) });
}

/** One job line in `/watches` and `wa watch list`. */
export function jobLine(job: WatchJob, targets: readonly WatchTarget[], index: number): string {
  const state =
    job.state === "active"
      ? t("watch.text.state.active")
      : job.state === "paused"
        ? t("watch.text.state.paused")
        : t("watch.text.state.deleted");
  const action =
    job.action === "suggest_reply"
      ? t("watch.text.action.suggestReply")
      : job.action === "summarize"
        ? t("watch.text.action.summarize")
        : t("watch.text.action.notifyOnly");
  const who = targets
    .map(
      (target) =>
        `${safe(target.label)}${target.kind === "group" && target.groupMode === "mentions" ? t("watch.text.mentionsOnly") : ""}`,
    )
    .join(", ");
  return `${index}. ${safe(job.name)} (${state}): ${who}; ${action}; ${ruleText(job)}.`;
}

function minutesText(sec: number): string {
  if (sec >= 3600 && sec % 3600 === 0) return tn("watch.text.hourCount", sec / 3600);
  return t("watch.text.minutesShort", { count: Math.round(sec / 60) });
}

/** The rule in words (list, card, `wa watch show`). */
export function ruleText(job: WatchJob): string {
  const window = describeWindow(job.activeWindow);
  const c = job.triggerConfig;
  switch (job.trigger) {
    case "keyword":
      return t("watch.text.ruleKeyword", {
        keywords: c.keywords.map((k) => `"${safe(k)}"`).join(", "),
        silence: minutesText(job.debounceSec),
        grace: minutesText(job.ownerGraceSec),
        window,
      });
    case "unanswered":
      return t("watch.text.ruleUnanswered", { after: minutesText(c.afterSec), window });
    case "schedule":
      return t("watch.text.ruleSchedule", { schedule: describeCron(c.cron) });
    default:
      return t("watch.text.ruleDefault", {
        silence: minutesText(job.debounceSec),
        grace: minutesText(job.ownerGraceSec),
        window,
      });
  }
}

const DAY_KEYS = [
  "watch.text.dayNames.sun",
  "watch.text.dayNames.mon",
  "watch.text.dayNames.tue",
  "watch.text.dayNames.wed",
  "watch.text.dayNames.thu",
  "watch.text.dayNames.fri",
  "watch.text.dayNames.sat",
] as const;

/** Short weekday name by cron index (0 = Sunday), in the current locale. */
function dayName(index: number): string {
  return t(DAY_KEYS[index % 7] as (typeof DAY_KEYS)[number]);
}

/** "0 18 * * 1-5" -> "Mon to Fri at 18:00"; anything that is not a simple daily or weekly schedule comes out as the expression. */
export function describeCron(cron: string | null): string {
  if (!cron) return t("watch.text.noSchedule");
  const m = /^(\d{1,2}) (\d{1,2}) \* \* (\*|[0-7](?:-[0-7])?(?:,[0-7])*)$/.exec(cron);
  if (!m) return t("watch.text.cronRaw", { cron });
  const time = `${String(m[2]).padStart(2, "0")}:${String(m[1]).padStart(2, "0")}`;
  const days = m[3] as string;
  if (days === "*") return t("watch.text.everyDayAt", { time });
  const range = /^([0-7])-([0-7])$/.exec(days);
  if (range)
    return t("watch.text.weekdayRange", {
      from: dayName(Number(range[1])),
      to: dayName(Number(range[2])),
      time,
    });
  return t("watch.text.daysAt", {
    days: days
      .split(",")
      .map((d) => dayName(Number(d)))
      .join(", "),
    time,
  });
}

// ---- Teams ---------------------------------------------------------------------------

const TEAMS_MAX_MESSAGES = 5;
const TEAMS_MAX_TEXT_CHARS = 600;
const TEAMS_MAX_AUTHOR_CHARS = 60;
const TEAMS_MAX_TOTAL_CHARS = 3500;
/** Invisible formatting and text-direction marks (code points, not language): stripped from third-party text. */
const INVISIBLE_CODES: ReadonlySet<number> = new Set([
  0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x2028, 0x2029, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066,
  0x2067, 0x2068, 0x2069, 0xfeff,
]);

/**
 * Third-party text turned into safe data for the notice: no control characters, no invisible marks, no `<` and
 * `>` (prompt markup), line breaks become spaces, cut at `max` characters. Decided by character code only.
 */
export function thirdPartyText(text: string, max: number): string {
  const kept = [...text].map((ch) => {
    const code = ch.codePointAt(0) ?? 0;
    if (code === 0x09 || code === 0x0a || code === 0x0d || ch === "<" || ch === ">") return " ";
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || INVISIBLE_CODES.has(code)) return "";
    return ch;
  });
  const flat = kept.join("").replace(/\s+/g, " ").trim();
  const chars = [...flat];
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : flat;
}

function teamsHeader(job: WatchJob, target: WatchTarget): string {
  const where = target.kind === "group" ? t("watch.text.teamsWhereGroup") : t("watch.text.teamsWhereChat");
  return `${watchHeader(job)}\n${t("watch.text.teamsLine", { label: safe(target.label), where })}`;
}

/**
 * Notice for a Teams burst with the message text (read at trigger time, in memory). Up to 5 messages, the most
 * recent ones, each on a single line: the text goes out as a quoted JSON string, so a forged line break cannot
 * become a line "from the owner" or a stray "yes". The owner's own messages are left out.
 */
export function teamsBurstNotice(
  job: WatchJob,
  target: WatchTarget,
  burst: ChatBurst,
  messages: readonly TeamsMessageView[],
  now: number,
): string {
  const theirs = messages.filter((m) => !m.fromSelf).sort((a, b) => a.at - b.at);
  const waited = Math.max(1, Math.round((now - burst.firstAt) / 60_000));
  const lines = [
    teamsHeader(job, target),
    t("watch.text.teamsBurstWaiting", {
      messages: tn("watch.text.messageCount", burst.count),
      span: span(burst, now),
      waited: tn("watch.text.minuteCount", waited),
    }),
    t("watch.text.thirdPartyHeader"),
  ];
  let used = lines.join("\n").length;
  let shown = 0;
  for (const m of theirs.slice(-TEAMS_MAX_MESSAGES)) {
    // The author is also a quoted JSON string: neutralizes *, _ and ~ (WhatsApp formatting) and line breaks.
    const author = JSON.stringify(
      thirdPartyText(m.author ?? "", TEAMS_MAX_AUTHOR_CHARS) || t("watch.text.unknownAuthor"),
    );
    const line = `• ${author}, ${formatLocal(m.at, now)}: ${JSON.stringify(thirdPartyText(m.text, TEAMS_MAX_TEXT_CHARS))}`;
    if (used + line.length + 1 > TEAMS_MAX_TOTAL_CHARS) break;
    lines.push(line);
    used += line.length + 1;
    shown += 1;
  }
  const more = Math.max(burst.count, theirs.length) - shown;
  if (more > 0) lines.push(t("watch.text.teamsMore", { more: tn("watch.text.moreMessageCount", more) }));
  if (burst.deferred) lines.push(t("watch.text.heldForWindow", { window: describeWindow(job.activeWindow) }));
  return lines.join("\n");
}

/** Fixed notice, without third-party text, for when reading the Teams messages fails or comes back empty. */
export function teamsUnreadableNotice(
  job: WatchJob,
  target: WatchTarget,
  burst: ChatBurst,
  now: number,
): string {
  return [
    teamsHeader(job, target),
    t("watch.text.teamsUnreadableWaiting", {
      messages: tn("watch.text.messageCount", burst.count),
      span: span(burst, now),
    }),
    t("watch.text.teamsUnreadable"),
  ].join("\n");
}

/** Fixed text to the owner about the Teams source (login, gap, cursor, contract, start). No third-party text. */
export function teamsSourceNotice(kind: TeamsSourceNotice, account: string): string {
  const args = { account: safe(account) };
  switch (kind) {
    case "login_expired":
      return t("watch.text.teamsSource.loginExpired", args);
    case "gap":
      return t("watch.text.teamsSource.gap", args);
    case "cursor_invalid":
      return t("watch.text.teamsSource.cursorInvalid", args);
    case "contract_changed":
      return t("watch.text.teamsSource.contractChanged", args);
    case "start_failed":
      return t("watch.text.teamsSource.startFailed", args);
  }
}

/** Shell-safe single quotes (a command the owner or a session will run must not pick up a `;` from the id). */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}
