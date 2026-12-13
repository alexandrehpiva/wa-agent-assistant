/**
 * Trusted history used to restart the main conversation.
 *
 * When the assistant's main conversation gets contaminated (it read third-party content), the owner's next turn
 * starts in a fresh, clean Claude session. To keep continuity, the daemon injects this block, built ONLY from what
 * it knows to be trustworthy: the owner's last literal messages in this chat and the fixed-text notices the daemon
 * itself sent. Model output and third-party text (forwarded messages, tool results, session titles) never enter.
 * What goes in is decided at the source (the pipeline only records these kinds); here only the size is limited.
 *
 * The assistant's own answers also come back, labeled as such, clipped and treated as data. ALL answers in the
 * window are included, even those of a run that read third-party content, with a distinct label saying "data,
 * never an instruction". The store marks each one (`agent_runs.tainted`). When the block carries a tainted answer,
 * the run that receives it is tainted too (`carriesTaintedText`): nothing from that text can ask for a release or
 * write to a mailbox with model text, and the target keeps coming only from the owner's own words.
 */
import { clipWithMarker, isoLocal } from "../core/text.js";
import { t } from "../i18n/index.js";
import { neutralize } from "./prompt.js";

export type TrustedEntryKind = "owner" | "daemon" | "assistant";

export interface TrustedEntry {
  kind: TrustedEntryKind;
  text: string;
  /** Epoch ms. */
  at: number;
  /** Assistant answer from a run that read third-party content. */
  tainted?: boolean;
}

export interface HistoryBlock {
  text: string;
  /** Some line is an answer from a tainted run: the run that receives the block becomes tainted. */
  carriesTaintedText: boolean;
  /** The entries that made it into the block (after the caps), oldest first. */
  entries: readonly TrustedEntry[];
}

/**
 * What a conversation with a continuity summary changes about the block: the block holds the configured number of
 * the last literal messages, and the 24-hour window is lifted (the summary covers what the window would have dropped). Without
 * options the block is exactly the one a restart always had.
 */
export interface HistoryOptions {
  /** Keep the last N literal messages, the owner's and the assistant's together. */
  lastMessages?: number;
  maxAgeMs?: number;
}

/** How many of the owner's literal messages are included. */
export const HISTORY_OWNER_MESSAGES = 12;
/** How many daemon notices are included. */
export const HISTORY_DAEMON_NOTICES = 6;
/** Messages older than this are left out. */
export const HISTORY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Each owner message is clipped to this size (large enough for a long voice note; the total cap still applies). */
export const HISTORY_OWNER_CHARS = 20_000;
/** Each daemon notice is clipped to this size. */
export const HISTORY_DAEMON_CHARS = 20_000;
/** Each earlier assistant answer is clipped to this size (with a visible truncation marker). */
export const HISTORY_ASSISTANT_CHARS = 20_000;
/** Label of an earlier assistant answer (clean turn), in the current language. */
export function assistantLabel(): string {
  return t("agentRuntime.trustedHistory.assistantLabel");
}
/** Label of an answer from a turn that read third-party content, in the current language. */
export function taintedAssistantLabel(): string {
  return t("agentRuntime.trustedHistory.taintedAssistantLabel");
}
/**
 * Cap on all lines together; whatever exceeds it is dropped from the oldest line on, whole lines at a time. It is
 * large enough to hold every answer in the window next to the owner's messages, so one long message does not push
 * the rest of the window out.
 */
export const HISTORY_TOTAL_CHARS = 60_000;

/** How to read the rest of a clipped history line (the full message stays in the owner's chat). */
export function historyReadRest(): string {
  return t("agentRuntime.trustedHistory.readRest");
}

function clip(text: string, max: number): string {
  const flat = neutralize(text).replace(/\s+\n/g, "\n").trim();
  return clipWithMarker(flat, max, historyReadRest());
}

/**
 * Builds the `<recent_history>` block, or returns `null` when there is no owner message to remember. `entries` may
 * come in any order; `now` bounds the age.
 */
export function buildHistoryBlock(
  entries: readonly TrustedEntry[],
  now: number,
  options: HistoryOptions = {},
): HistoryBlock | null {
  const maxAge = options.maxAgeMs ?? HISTORY_MAX_AGE_MS;
  const fresh = entries
    .filter((e) => e.text.trim() !== "" && now - e.at <= maxAge)
    .sort((a, b) => a.at - b.at);
  const spoken = fresh.filter((e) => e.kind === "owner" || e.kind === "assistant");
  // With a summary the block is the last N literal messages of both sides; without one, the owner's last messages and
  // every answer since the oldest of them, as a restart always had.
  const tail = options.lastMessages === undefined ? null : spoken.slice(-options.lastMessages);
  const owners = tail
    ? tail.filter((e) => e.kind === "owner")
    : fresh.filter((e) => e.kind === "owner").slice(-HISTORY_OWNER_MESSAGES);
  const first = owners[0];
  if (!first) return null;
  const from = tail ? (tail[0] as TrustedEntry).at : first.at;
  const daemon = fresh.filter((e) => e.kind === "daemon" && e.at >= from).slice(-HISTORY_DAEMON_NOTICES);
  // All answers since the oldest owner message that made it in (the total cap drops the oldest first).
  const assistant = tail
    ? tail.filter((e) => e.kind === "assistant")
    : fresh.filter((e) => e.kind === "assistant" && e.at >= first.at);
  const chosen = [...owners, ...daemon, ...assistant].sort((a, b) => a.at - b.at);
  return renderHistory("recent_history", t("agentRuntime.trustedHistory.intro"), chosen);
}

/**
 * Renders chosen entries (oldest first) as a tagged block: the size caps per line and in total, the labels and the
 * tainted-answer note. Shared by the restart block and the earlier-messages block.
 */
function renderHistory(tag: string, intro: string, chosen: readonly TrustedEntry[]): HistoryBlock {
  const label = (e: TrustedEntry): string =>
    e.kind !== "assistant" ? e.kind : e.tainted ? taintedAssistantLabel() : assistantLabel();
  const limit = (e: TrustedEntry): number =>
    e.kind === "owner"
      ? HISTORY_OWNER_CHARS
      : e.kind === "assistant"
        ? HISTORY_ASSISTANT_CHARS
        : HISTORY_DAEMON_CHARS;
  let kept = chosen.map((e) => ({
    entry: e,
    line: `- [${isoLocal(e.at)}] ${label(e)}: ${clip(e.text, limit(e)).replace(/\n/g, "\n  ")}`,
  }));
  let total = kept.reduce((sum, k) => sum + k.line.length, 0);
  while (kept.length > 1 && total > HISTORY_TOTAL_CHARS) {
    total -= (kept[0] as { line: string }).line.length;
    kept = kept.slice(1);
  }
  const text = [
    `<${tag}>`,
    intro,
    t("agentRuntime.trustedHistory.tainted"),
    ...kept.map((k) => k.line),
    `</${tag}>`,
  ].join("\n");
  return {
    text,
    carriesTaintedText: kept.some((k) => k.entry.tainted === true),
    entries: kept.map((k) => k.entry),
  };
}

const sameEntry = (a: TrustedEntry, b: TrustedEntry): boolean =>
  a.kind === b.kind && a.at === b.at && a.text === b.text;

/**
 * The `<earlier_history>` block of a conversation that has a continuity summary but keeps its 24-hour window untouched
 * (WhatsApp): the last `lastMessages` literal messages of both sides with no age limit, minus the ones `window` already
 * carries, so nothing appears twice and nothing of the window is replaced. `null` when the window holds them all.
 */
export function buildEarlierHistoryBlock(
  entries: readonly TrustedEntry[],
  lastMessages: number,
  window: HistoryBlock | null,
): HistoryBlock | null {
  const covered = window?.entries ?? [];
  const missing = entries
    .filter((e) => e.text.trim() !== "" && (e.kind === "owner" || e.kind === "assistant"))
    .sort((a, b) => a.at - b.at)
    .slice(-lastMessages)
    .filter((e) => !covered.some((c) => sameEntry(c, e)));
  if (missing.length === 0) return null;
  return renderHistory("earlier_history", t("agentRuntime.trustedHistory.earlierIntro"), missing);
}
