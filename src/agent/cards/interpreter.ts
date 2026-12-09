/**
 * Interpreter for the owner's replies to daemon cards. It replaces closed word lists (yes/no/ok/cancel and the like)
 * that used to decide by regex how the owner answered a card. Now:
 * - a digit, a typed code and a reaction stay STRUCTURAL and are decided first, without a model;
 * - a reply in free words goes to a model WITHOUT tools that only returns, as JSON, which card and which option;
 * - the daemon validates the JSON (open card, existing option) and whoever owns the card applies it, with its own
 *   guards (deadline, active run, required route for a tainted request, tier).
 * The prompt carries only daemon text (id, kind, options) and the owner's message; never an action summary, contact
 * name or session title, which can carry third-party text and inject an answer.
 */
import { neutralize } from "../prompt.js";

/** Maximum size of an owner message sent to the interpreter; anything longer follows the regular path. */
export const CARD_REPLY_MAX_CHARS = 300;

export type CardKind =
  | "approval"
  | "revival"
  | "watch_create"
  | "watch_edit"
  | "relay"
  | "unlock_confirm"
  | "resend"
  /** Confirmation of a send to a group (yes, no or adjust). */
  | "group_send"
  /** What to do with the owner's messages that arrived late (1 run all, 2 choose, 3 discard). */
  | "late_messages"
  /** Undo the schedule change the group assistant made (yes undoes, no keeps). */
  | "schedule_undo"
  /** Reply the watch will send in a Teams chat (yes, no or adjust, with the owner's text). */
  | "teams_reply";

export interface CardBrief {
  id: string;
  kind: CardKind;
  /** Daemon text that tells cards of the same kind apart (routine name; only letters, digits and `._-`). */
  label?: string;
  /** Watch: how many options each target has, in order. Held message: `[n]` possible sessions. */
  optionsPerTarget?: number[];
  /** The owner replied quoting this card's message (a fact known to the daemon). */
  quoted?: boolean;
}

/**
 * `adjust` exists only on the group-send card and the Teams reply card: the owner's words are the adjustment.
 * `text` (Teams card only): the whole text the owner wrote to be sent, copied from his message; whoever applies it
 * checks that it is literally there.
 */
export type CardChoice =
  | { kind: "yes" }
  | { kind: "no" }
  | { kind: "picks"; picks: number[] }
  | { kind: "adjust"; text?: string };

export type CardVerdict =
  | { kind: "answer"; card: CardBrief; choice: CardChoice }
  | { kind: "none" }
  | { kind: "unclear" };

const KIND_TEXT: Record<CardKind, string> = {
  teams_reply:
    "confirmation of one reply the daemon will send in a Microsoft Teams chat exactly as it showed the owner. Choices: yes (send exactly that, with no change), no (do not send), or adjust (the owner wants something changed before sending: any instruction about the wording, a correction, a new text, a condition about the content).",
  schedule_undo:
    "undo of a schedule change the group assistant made and the daemon told the owner about. Choices: yes (put the previous schedule back; only when the owner clearly asks to undo, revert or restore it; a bare yes or ok is NOT an answer to this card, and when another card is open a bare yes or no belongs to that other card) or no (keep the new schedule, only when the owner clearly says to keep it).",
  late_messages:
    "what to do with the owner's own messages that arrived late while the daemon was offline. Options: 1 = run all of them now, 2 = let the owner choose which ones, 3 = discard them. Choices: picks with one option number (1, 2 or 3), or no to discard (same as 3).",
  approval: "approval of an action the assistant asked to do. Choices: yes (approve) or no (deny).",
  revival: "second confirmation of an action whose approval had expired. Choices: yes (do it now) or no.",
  watch_create:
    "activation of a new watch. Choices: picks (one option number per target, in order) to activate, or no to give up.",
  watch_edit:
    "change of an existing watch. Choices: picks (one option number per new target, in order; [] when there is none) to apply, or no to give up.",
  relay:
    "which session receives the owner's held message. Choices: picks with one option number, or no to give up.",
  unlock_confirm:
    "whether the daemon should ask the authenticator code for a wide unlock the owner may have asked. Choices: yes or no.",
  resend:
    "which of the owner's rejected notes (listed with numbers in the daemon's notice) to send again to its session. Choices: picks with one option number, or no to give up.",
  group_send:
    "confirmation of one message (or group change) the daemon will send to a WhatsApp group exactly as it showed the owner. Choices: yes (send exactly that, with no change), no (do not send), or adjust (the owner wants something changed before sending: any instruction about the wording, a correction, a new text, a condition about the content).",
};

/** Added to the prompt only when a Teams reply card is open (the prompt for other cards does not change). */
const TEAMS_REPLY_RULES = [
  'A teams_reply card takes "adjust" too, and a "yes" to it that also asks for any change is "adjust", never "yes".',
  'When the owner\'s message contains the complete new reply he wants sent to a teams_reply card, add it copied character by character from his message: {"card":"<card id>","choice":"adjust","text":"<the exact reply>"}. Otherwise leave text out.',
];

/** Prompt for the tool-less run: only daemon cards and the owner's message, labeled as data to classify. */
export function buildCardPrompt(ownerText: string, cards: readonly CardBrief[]): string {
  const lines = cards.map((c) => {
    const options =
      c.optionsPerTarget && c.optionsPerTarget.length > 0
        ? ` Options per target: ${c.optionsPerTarget.map((n, i) => `target ${i + 1} has ${n}`).join(", ")}.`
        : "";
    const label = c.label ? ` Routine: ${c.label}.` : "";
    return `- card "${c.id}"${c.quoted ? " (the owner replied quoting this card)" : ""}: ${KIND_TEXT[c.kind]}${options}${label}`;
  });
  const teamsOpen = cards.some((c) => c.kind === "teams_reply");
  // Without an open Teams card, the prompt for WhatsApp cards stays exactly as it was.
  const adjustKinds = teamsOpen ? "only for a group_send or teams_reply card" : "only for a group_send card";
  return [
    "You classify one short WhatsApp message from the owner. The daemon is waiting for his answer to these cards:",
    ...lines,
    "",
    "Decide whether the message answers one of the cards, and how. The owner writes naturally (any wording, slang, a complaint, a yes with extra words). A message that asks something new, changes the subject or adds a condition you cannot express with the choices is NOT an answer. When several cards could fit and the message does not say which, the answer is unclear.",
    `Reply with ONE line of JSON and nothing else: {"card":"<card id>","choice":"yes"} or {"card":"<card id>","choice":"no"} or {"card":"<card id>","choice":"picks","picks":[1,2]} or {"card":"<card id>","choice":"adjust"} (${adjustKinds}) or {"card":null,"choice":"none"} (not an answer) or {"card":null,"choice":"unclear"}.`,
    'A "yes" to a group_send card that also asks for any change is "adjust", never "yes".',
    ...(teamsOpen ? TEAMS_REPLY_RULES : []),
    "",
    "<owner_message>",
    neutralize(ownerText),
    "</owner_message>",
  ].join("\n");
}

function firstJsonObject(raw: string): unknown {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
}

/**
 * Validates the model output against the open cards. Anything that is not exactly an existing card with a choice
 * possible for its kind becomes `none` (nothing is decided).
 */
export function parseCardVerdict(raw: string, cards: readonly CardBrief[]): CardVerdict {
  const parsed = firstJsonObject(raw);
  if (!parsed || typeof parsed !== "object") return { kind: "none" };
  const obj = parsed as { card?: unknown; choice?: unknown; picks?: unknown; text?: unknown };
  if (obj.choice === "unclear") return { kind: "unclear" };
  if (typeof obj.card !== "string") return { kind: "none" };
  const card = cards.find((c) => c.id === obj.card);
  if (!card) return { kind: "none" };
  if (obj.choice === "adjust") {
    if (card.kind === "teams_reply") {
      const text = typeof obj.text === "string" && obj.text.trim() !== "" ? obj.text : null;
      return { kind: "answer", card, choice: { kind: "adjust", ...(text !== null ? { text } : {}) } };
    }
    return card.kind === "group_send"
      ? { kind: "answer", card, choice: { kind: "adjust" } }
      : { kind: "none" };
  }
  if (obj.choice === "yes" || obj.choice === "no") {
    if (
      obj.choice === "yes" &&
      (card.kind === "watch_create" ||
        card.kind === "relay" ||
        card.kind === "resend" ||
        card.kind === "late_messages")
    ) {
      // A "yes" on a choice card only counts when every target has a single option.
      const per = card.optionsPerTarget ?? [];
      if (per.length === 0 || per.some((n) => n !== 1)) return { kind: "unclear" };
      return { kind: "answer", card, choice: { kind: "picks", picks: per.map(() => 1) } };
    }
    if (obj.choice === "yes" && card.kind === "watch_edit") {
      const per = card.optionsPerTarget ?? [];
      if (per.some((n) => n !== 1)) return { kind: "unclear" };
      return { kind: "answer", card, choice: { kind: "picks", picks: per.map(() => 1) } };
    }
    return { kind: "answer", card, choice: { kind: obj.choice } };
  }
  if (obj.choice === "picks" && Array.isArray(obj.picks)) {
    if (
      card.kind !== "watch_create" &&
      card.kind !== "watch_edit" &&
      card.kind !== "relay" &&
      card.kind !== "resend" &&
      card.kind !== "late_messages"
    )
      return { kind: "none" };
    const per = card.optionsPerTarget ?? [];
    const picks = obj.picks;
    if (picks.length !== per.length) return { kind: "unclear" };
    for (const [i, p] of picks.entries()) {
      if (typeof p !== "number" || !Number.isInteger(p) || p < 1 || p > (per[i] ?? 0))
        return { kind: "unclear" };
    }
    return { kind: "answer", card, choice: { kind: "picks", picks: picks as number[] } };
  }
  return { kind: "none" };
}
