/**
 * The `<conversation_state>` block: the conversation thread, built by the DAEMON every turn. Only facts the daemon
 * observed enter (tool results, database, the owner's text); never text written by the model. The session name is a
 * transcript title (third party): sanitized and short, as in `<daemon_state>`.
 */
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

export const CONVERSATION_STATE_RULE =
  "Rules: resolve 'the session', 'it', 'that one' or no session name from owner_latest_target, and read this block before you decide. You choose the session of a note yourself (from this block, the conversation and the catalog) and send it through the box right away; the daemon accepts your choice and tells the owner where it went. Only when you really cannot tell, hold his message (hold: true) and ask him in one short natural sentence. Say about a delivery only what its state says.";

const HOW: Record<TargetHow, string> = {
  named: "the owner wrote its name",
  quote: "the owner quoted a message about it",
  anchor: "the owner named no session and it was the previous target",
  confirmed: "the owner picked it by number on a card",
  created: "created in the owner's turn",
  clean_choice: "chosen by the assistant from the owner's words in a turn with no third-party content",
  model_choice: "chosen by the assistant in a turn that read third-party content (the owner can correct it)",
  unconfirmed: "picked by the assistant, NOT confirmed by the owner",
};

const DELEGATION_STATE: Record<string, string> = {
  queued: "accepted, not run yet",
  awaiting_handoff:
    "not started: the session is open on the computer and the owner was asked to close it or to say to continue",
  started: "running now",
  completed: "finished, the owner was not told yet",
  completed_not_relayed: "finished, the result message is still being retried",
  relayed: "finished and the result was sent to the owner",
  failed: "failed",
  timed_out_unknown: "lost by the daemon, unknown whether it was written",
};

const INBOX_STATE: Record<string, string> = {
  pending: "left in the box, the session has not read it yet",
  done: "read by the session",
  rejected: "rejected by the session hook",
};

export function deliveryStateText(kind: "delegation" | "inbox", state: string): string {
  return (kind === "inbox" ? INBOX_STATE : DELEGATION_STATE)[state] ?? state;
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

  const head = [
    "<conversation_state>",
    "Thread of this conversation, kept by the daemon from what it observed in tool results and in its database (never from model text).",
  ];
  const sections: string[][] = [];
  if (latest) {
    sections.push([
      `owner_latest_target: "${name(latest.name)}", set by the owner at ${formatLocal(latest.at, input.now)}; a request with no session name (or "it", "there", "the session") goes to it, and the daemon accepts the write`,
    ]);
  }
  if (targets.length > 0) {
    sections.push([
      "recent_session_targets:",
      ...targets.map(
        (t) =>
          `- "${name(t.name)}" (session_id ${t.sessionId}) used at ${formatLocal(t.at, input.now)}; target confirmation: ${HOW[t.how]}; inbox: ${t.inbox ?? "n/a"}; activity: ${t.activity}`,
      ),
    ]);
  }
  if (deliveries.length > 0) {
    sections.push([
      "recent_deliveries:",
      ...deliveries.map(
        (d) =>
          `- ${formatLocal(d.at, input.now)} to "${name(d.name)}" by ${d.kind === "inbox" ? "the session box" : "a delegated run"}: ${deliveryStateText(d.kind, d.state)}`,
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
  let lines = [...head, ...sections.flat(), CONVERSATION_STATE_RULE, "</conversation_state>"];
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
