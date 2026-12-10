/**
 * The `<conversation_state>` block: the conversation thread, built by the DAEMON every turn. Only facts the daemon
 * observed enter (tool results, database, the owner's text); never text written by the model. The session name is a
 * transcript title (third party): sanitized and short, as in `<daemon_state>`.
 */
import { t } from "../../i18n/index.js";
import { formatLocal, safeLabel } from "../daemon-state.js";
import type { TargetHow } from "./store.js";

export interface BlockTarget {
  sessionId: string;
  name: string;
  at: number;
  how: TargetHow;
  /** Inbox: `ready`, or the reason it is not ready. `null` = not applicable. */
  inbox: string | null;
  /** `idle`, `busy` ou `unknown`. */
  activity: "idle" | "busy" | "closed" | "unknown";
}

export interface BlockDelivery {
  at: number;
  name: string;
  kind: "delegation" | "inbox";
  state: string;
}

export interface BlockLine {
  at: number;
  text: string;
}

export interface ConversationBlockInput {
  now: number;
  /** The last target the OWNER set (what applies when no name is given), if any. */
  ownerLatest?: { name: string; at: number } | null;
  targets: readonly BlockTarget[];
  deliveries: readonly BlockDelivery[];
  questions: readonly BlockLine[];
  actions: readonly BlockLine[];
}

export const MAX_BLOCK_TARGETS = 4;
export const MAX_BLOCK_DELIVERIES = 4;
export const MAX_BLOCK_QUESTIONS = 3;
export const MAX_BLOCK_ACTIONS = 8;
export const BLOCK_NAME_CHARS = 40;
export const BLOCK_TOTAL_CHARS = 3500;

export const conversationStateRule = (): string => t("agentChat.block.stateRule");

function howText(how: TargetHow): string {
  switch (how) {
    case "named":
      return t("agentChat.block.howNamed");
    case "quote":
      return t("agentChat.block.howQuote");
    case "anchor":
      return t("agentChat.block.howAnchor");
    case "confirmed":
      return t("agentChat.block.howConfirmed");
    case "created":
      return t("agentChat.block.howCreated");
    case "clean_choice":
      return t("agentChat.block.howCleanChoice");
    case "model_choice":
      return t("agentChat.block.howModelChoice");
    case "unconfirmed":
      return t("agentChat.block.howUnconfirmed");
  }
}

function delegationStateText(state: string): string {
  switch (state) {
    case "queued":
      return t("agentChat.block.delegationQueued");
    case "awaiting_handoff":
      return t("agentChat.block.delegationAwaitingHandoff");
    case "started":
      return t("agentChat.block.delegationStarted");
    case "completed":
      return t("agentChat.block.delegationCompleted");
    case "completed_not_relayed":
      return t("agentChat.block.delegationCompletedNotRelayed");
    case "relayed":
      return t("agentChat.block.delegationRelayed");
    case "failed":
      return t("agentChat.block.delegationFailed");
    case "timed_out_unknown":
      return t("agentChat.block.delegationTimedOutUnknown");
    default:
      return state;
  }
}

function inboxStateText(state: string): string {
  switch (state) {
    case "pending":
      return t("agentChat.block.inboxPending");
    case "done":
      return t("agentChat.block.inboxDone");
    case "rejected":
      return t("agentChat.block.inboxRejected");
    default:
      return state;
  }
}

export function deliveryStateText(kind: "delegation" | "inbox", state: string): string {
  return kind === "inbox" ? inboxStateText(state) : delegationStateText(state);
}

function name(text: string): string {
  const flat = safeLabel(text).replace(/"/g, "'");
  return [...flat].length > BLOCK_NAME_CHARS
    ? `${[...flat].slice(0, BLOCK_NAME_CHARS - 3).join("")}...`
    : flat;
}

/** `null` when there is nothing to say (new conversation, no target, delivery, question or action). */
export function buildConversationStateBlock(input: ConversationBlockInput): string | null {
  const targets = input.targets.slice(0, MAX_BLOCK_TARGETS);
  const deliveries = input.deliveries.slice(0, MAX_BLOCK_DELIVERIES);
  const questions = input.questions.slice(0, MAX_BLOCK_QUESTIONS);
  const actions = input.actions.slice(-MAX_BLOCK_ACTIONS);
  const latest = input.ownerLatest ?? null;
  if (targets.length + deliveries.length + questions.length + actions.length === 0 && latest === null)
    return null;

  const head = ["<conversation_state>", t("agentChat.block.threadHead")];
  const sections: string[][] = [];
  if (latest) {
    sections.push([
      t("agentChat.block.ownerLatestTarget", {
        name: name(latest.name),
        time: formatLocal(latest.at, input.now),
      }),
    ]);
  }
  if (targets.length > 0) {
    sections.push([
      "recent_session_targets:",
      ...targets.map((tg) =>
        t("agentChat.block.targetLine", {
          name: name(tg.name),
          sessionId: tg.sessionId,
          time: formatLocal(tg.at, input.now),
          how: howText(tg.how),
          inbox: tg.inbox ?? "n/a",
          activity: tg.activity,
        }),
      ),
    ]);
  }
  if (deliveries.length > 0) {
    sections.push([
      "recent_deliveries:",
      ...deliveries.map((d) =>
        t(d.kind === "inbox" ? "agentChat.block.deliveryInbox" : "agentChat.block.deliveryDelegated", {
          time: formatLocal(d.at, input.now),
          name: name(d.name),
          state: deliveryStateText(d.kind, d.state),
        }),
      ),
    ]);
  }
  if (questions.length > 0) {
    sections.push([
      "open_questions_to_owner:",
      ...questions.map((q) => `- ${formatLocal(q.at, input.now)} ${safeLabel(q.text)}`),
    ]);
  }
  if (actions.length > 0) {
    sections.push([
      "action_ledger (oldest first):",
      ...actions.map((a) => `- ${formatLocal(a.at, input.now)} ${safeLabel(a.text)}`),
    ]);
  }
  // Size cap: any excess is trimmed from the oldest action lines first.
  let lines = [...head, ...sections.flat(), conversationStateRule(), "</conversation_state>"];
  let shrink = 0;
  while (lines.join("\n").length > BLOCK_TOTAL_CHARS && shrink < 20) {
    const idx = lines.findIndex(
      (l) => l.startsWith("- ") && actions.some((a) => l.includes(safeLabel(a.text))),
    );
    if (idx < 0) break;
    lines = [...lines.slice(0, idx), ...lines.slice(idx + 1)];
    shrink += 1;
  }
  return lines.join("\n");
}
