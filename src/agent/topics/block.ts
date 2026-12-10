/**
 * The `<conversation_topics>` block: the assistant's own working memory, assembled by the DAEMON on every turn (with
 * `--resume` or after the Claude conversation rotates, which is exactly when it matters). The topic text was written
 * by the model, so it is neutralized and labelled as data, never as an instruction from the owner. `unverified` topics
 * (written by a run that read third-party content) go in a section of their own. Nothing disappears silently: what did
 * not fit says how many were left out and how to find them.
 */

import { t } from "../../i18n/index.js";
import { formatLocal, safeLabel } from "../daemon-state.js";
import { neutralize } from "../prompt.js";
import { type Topic, TopicStatus, type TopicStore } from "./store.js";

export const TOPICS_BLOCK_TOTAL_CHARS = 4000;
export const TOPICS_MAX_ACTIVE = 8;
export const TOPICS_MAX_DORMANT = 15;
export const TOPICS_SUMMARY_CHARS = 600;
/** How many topics the block fetches per status (those beyond the display cap only count towards the omitted total). */
const FETCH_LIMIT = 100;

const OPEN_TAG = "<conversation_topics>";
const CLOSE_TAG = "</conversation_topics>";
function headerText(): string {
  return t("agentCli.block.header");
}
function noneLine(): string {
  return t("agentCli.block.noneLine");
}
function unverifiedHeading(): string {
  return t("agentCli.block.unverifiedHeading");
}
function searchHint(): string {
  return t("agentCli.block.searchHint");
}

function oneLine(text: string): string {
  return safeLabel(neutralize(text));
}

function sessionPart(topic: Topic): string {
  if (!topic.sessionId && !topic.sessionName) return "";
  const name = topic.sessionName ? `"${oneLine(topic.sessionName)}"` : "";
  const id = topic.sessionId ? ` (${oneLine(topic.sessionId)})` : "";
  return ` | ${t("agentCli.block.sessionLabel")} ${name}${id}`.replace(/\s+$/, "");
}

function summaryOf(topic: Topic): string {
  const text = neutralize(topic.summary).trim();
  // Cut by character (code point), never in the middle of an emoji or a combining accent in UTF-16.
  const chars = [...text];
  if (chars.length <= TOPICS_SUMMARY_CHARS) return text;
  return t("agentCli.block.truncated", {
    text: chars.slice(0, TOPICS_SUMMARY_CHARS).join("").trimEnd(),
    total: chars.length,
    id: topic.id,
  });
}

function activeEntry(topic: Topic, now: number): string {
  const head = t("agentCli.block.activeHead", {
    id: topic.id,
    title: oneLine(topic.title),
    session: sessionPart(topic),
    when: formatLocal(topic.updatedAt, now),
  });
  return `${head}\n  ${summaryOf(topic).replace(/\n/g, "\n  ")}`;
}

function dormantEntry(topic: Topic, now: number): string {
  return t("agentCli.block.dormantHead", {
    id: topic.id,
    title: oneLine(topic.title),
    session: sessionPart(topic),
    when: formatLocal(topic.updatedAt, now),
  });
}

interface Section {
  heading: string;
  entries: string[];
  /** How many topics of this status did not make it into the list (display cut). */
  cut: number;
}

function render(sections: readonly Section[], tail: readonly string[]): string {
  const parts = [OPEN_TAG, headerText()];
  for (const s of sections) {
    if (s.entries.length === 0 && s.cut === 0) continue;
    parts.push(s.heading, ...s.entries);
    if (s.cut > 0) parts.push(t("agentCli.block.moreNotShown", { count: s.cut, hint: searchHint() }));
  }
  parts.push(...tail, CLOSE_TAG);
  return parts.join("\n");
}

/**
 * Builds the block. Applies the store's time ceiling first. A store failure propagates to the caller (the pipeline logs
 * a warning and continues without the block). With no topics: a short block that teaches how to create one.
 */
export function buildTopicsBlock(store: TopicStore, now: number): string {
  return buildTopicsBlockResult(store, now).text;
}

/** The block plus the structural signal that it shows an `unverified` topic (text that may have come from third parties). */
export interface TopicsBlockResult {
  text: string;
  includesUnverified: boolean;
}

/**
 * Like `buildTopicsBlock`, and reports whether any `unverified` topic made it into the text. The pipeline uses the
 * signal so that a turn that saw this text does not save a directive: third-party text never becomes a persistent rule.
 */
export function buildTopicsBlockResult(store: TopicStore, now: number): TopicsBlockResult {
  store.applyTimeCeiling();
  const counts = store.counts();
  const total = counts.active + counts.dormant + counts.archived;
  if (total === 0)
    return { text: [OPEN_TAG, headerText(), noneLine(), CLOSE_TAG].join("\n"), includesUnverified: false };

  const fetch = (status: TopicStatus): Topic[] => store.list({ status, limit: FETCH_LIMIT });
  const split = (status: TopicStatus, max: number): { trusted: Topic[]; untrusted: Topic[]; cut: number } => {
    const all = fetch(status);
    const shown = all.slice(0, max);
    return {
      trusted: shown.filter((t) => !t.unverified),
      untrusted: shown.filter((t) => t.unverified),
      cut: counts[status] - shown.length,
    };
  };
  const active = split(TopicStatus.Active, TOPICS_MAX_ACTIVE);
  const dormant = split(TopicStatus.Dormant, TOPICS_MAX_DORMANT);

  const archivedLine =
    counts.archived > 0
      ? [t("agentCli.block.archivedLine", { count: counts.archived, hint: searchHint() })]
      : [];

  const sections = (
    a: Topic[],
    d: Topic[],
    ua: Topic[],
    ud: Topic[],
    cutA: number,
    cutD: number,
  ): Section[] => [
    {
      heading: t("agentCli.block.activeHeading"),
      entries: a.map((t) => activeEntry(t, now)),
      cut: cutA,
    },
    { heading: t("agentCli.block.dormantHeading"), entries: d.map((t) => dormantEntry(t, now)), cut: cutD },
    {
      heading: unverifiedHeading(),
      entries: [...ua.map((t) => activeEntry(t, now)), ...ud.map((t) => dormantEntry(t, now))],
      cut: 0,
    },
  ];

  // Budget: drop from the tail (dormant, then active) until it fits and count what was dropped, so nothing vanishes silently.
  const a = [...active.trusted];
  const d = [...dormant.trusted];
  const ua = [...active.untrusted];
  const ud = [...dormant.untrusted];
  let cutA = active.cut;
  let cutD = dormant.cut;
  const build = (): string => render(sections(a, d, ua, ud, cutA, cutD), archivedLine);
  let text = build();
  while (text.length > TOPICS_BLOCK_TOTAL_CHARS) {
    if (ud.length > 0) {
      ud.pop();
      cutD += 1;
    } else if (d.length > 0) {
      d.pop();
      cutD += 1;
    } else if (ua.length > 0) {
      ua.pop();
      cutA += 1;
    } else if (a.length > 0) {
      a.pop();
      cutA += 1;
    } else break;
    text = build();
  }
  return { text, includesUnverified: ua.length + ud.length > 0 };
}
