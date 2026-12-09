/**
 * Confirmation card for sending to a group: group sending is conditional. Every group send, from any actor
 * (assistant, Claude Code session through MCP, terminal), arrives here through `WaService` and only proceeds
 * with the owner's yes to THIS card, which shows the group and the exact content.
 *
 * Guarantees:
 * - single use: each service request opens its own card and the answer resolves only that request; the
 *   `contentHash` comes back with the approval and the service checks it is the one of the send it is about
 *   to make;
 * - no shortcuts: this module knows no bypass, pre-authorization, revival or run scope; nothing but the
 *   owner's answer to this card approves;
 * - nobody to answer, deny: an assistant run the owner did not start (session notice, watch) is refused at once;
 * - no answer, no send: the card expires (`ttlMs`) and the owner is told;
 * - adjustment: the owner's words go back to the requester, who rewrites and calls again; the new text opens
 *   another card.
 *
 * Answers: digit 1 (yes) or 2 (no) quoting the card; in free words, the card interpreter returns yes, no or an
 * adjustment. Without quoting (bare digit or free words), it only counts when the card is the ONLY item
 * waiting, is the LAST daemon output in the own chat, was sent BEFORE the owner's message and the requesting
 * run did not read third-party content; otherwise the owner is told to quote the card. The card text comes from
 * the service (real input); the group name and third-party excerpts arrive already flattened and are treated as
 * data. Media (file or forwarded) goes to the owner's chat before the card, so he sees exactly what will go.
 */
import { randomBytes } from "node:crypto";
import type {
  Clock,
  GroupSendAction,
  GroupSendConfirmer,
  GroupSendConfirmRequest,
  GroupSendVerdict,
  SelfChatSender,
} from "../../core/agent-ports.js";
import type { ActorKind } from "../../core/types.js";
import { newSelfMessageId } from "../approvals/late-reply-notice.js";
import { classifyReply, ReplyClass } from "../approvals/reply-grammar.js";

/** Card deadline: 15 minutes (the same as a draft). */
export const GROUP_CARD_TTL_MS = 15 * 60_000;
/** Group cards open at the same time. */
export const GROUP_CARD_MAX_PENDING = 3;
/** Cap on the owner's words returned as an adjustment. */
const ADJUST_MAX_CHARS = 4_000;

export type GroupCardChoice = { kind: "yes" } | { kind: "no" } | { kind: "adjust"; instruction: string };

export interface GroupSendCardsDeps {
  sender: SelfChatSender;
  clock: Clock;
  /**
   * Was the assistant run started by the owner (his request in the chat, or a revival he confirmed)? `false` =
   * nobody to answer (session notice, watch, unknown run): the group send is refused without a card.
   */
  runAttended(runId: string): boolean;
  /**
   * Did the assistant run read third-party content? Tainted = card with a warning and an answer that only
   * counts when quoting the card. Missing or error = tainted (fail closed).
   */
  runTainted?(runId: string): boolean;
  /**
   * Id of the last daemon output in the own chat (output ledger) up to the instant of the owner's message,
   * not counting that message itself. `null` = unknown: a bare digit does not decide.
   */
  lastSelfOutputBefore?(owner: OwnerMessageRef): string | null;
  ttlMs?: number;
  maxPending?: number;
  logger?: { warn(obj: object, msg?: string): void; info(obj: object, msg?: string): void };
}

/** The owner's replying message (id and instant, from the database). */
export interface OwnerMessageRef {
  messageId: string;
  /** Epoch ms. */
  timestamp: number;
}

interface OpenCard {
  id: string;
  request: GroupSendConfirmRequest;
  /** Id of the card message in the own chat (for the quote). */
  messageId: string;
  /** Instant (epoch ms) at which WhatsApp recorded the card; `null` until the send returns. */
  sentAt: number | null;
  /** The requesting run read third-party content: only an answer quoting the card counts. */
  tainted: boolean;
  settle(verdict: GroupSendVerdict): void;
}

const HEADERS: Readonly<Record<GroupSendAction, (group: string) => string>> = {
  send_text: (g) => `I will send this to the group ${g}:`,
  send_media: (g) => `I will send this to the group ${g}:`,
  send_location: (g) => `I will send this to the group ${g}:`,
  send_contact: (g) => `I will send this to the group ${g}:`,
  send_poll: (g) => `I will send this to the group ${g}:`,
  send_forward: (g) => `I will forward this to the group ${g}:`,
  send_edit: (g) => `I will edit one of my messages in the group ${g}:`,
  send_delete: (g) => `I will delete a message in the group ${g}:`,
  react: (g) => `I will react in the group ${g}:`,
  group_create: (g) => `I will create a new group called ${g}:`,
  group_update: (g) => `I will change the group ${g}:`,
  group_participants: (g) => `I will change the participants of the group ${g}:`,
  group_leave: (g) => `I will leave the group ${g}.`,
};

/**
 * Who is asking. The daemon knows the assistant and the daemon itself; MCP, terminal and session are what the
 * client ITSELF declared in the connection header (this is not authentication), and the card says so.
 */
const ACTOR_WORDS: Readonly<Record<ActorKind | "daemon", string>> = {
  assistant: "the assistant",
  mcp: "a Claude Code session (MCP), as the client itself declared",
  cli: "the terminal (wa command), as the client itself declared",
  session: "a Claude Code session, as the client itself declared",
  daemon: "the daemon",
};

/** Card warning for a request made by a run that read third-party content (same sentence as the approval request). */
export const GROUP_CARD_TAINT_WARNING =
  "This request came from other people's content, not from you, so check it carefully.";
/** How to answer when a bare digit does not count. */
const QUOTE_ONLY_LINE =
  "To answer, quote THIS message (swipe to reply) with 1, 2 or the adjustment; a bare 1 does not count in this case.";

function isAdmin(action: GroupSendAction): boolean {
  return action.startsWith("group_");
}

/** Card text: group (with disambiguator and same-name warning), exact content, who asked and the three answers. */
export function groupCardText(request: GroupSendConfirmRequest, options: { tainted?: boolean } = {}): string {
  const header = HEADERS[request.action](request.groupLabel);
  const ask = isAdmin(request.action) ? "Can I do it?" : "Can I send it?";
  return [
    header,
    ...(request.groupWarning ? [request.groupWarning] : []),
    ...(request.action === "group_leave" ? [] : ["", request.body]),
    "",
    `Requested by: ${ACTOR_WORDS[request.actor]}.`,
    ...(options.tainted ? [GROUP_CARD_TAINT_WARNING] : []),
    `${ask} 1 yes, 2 no, or write the adjustment.`,
    ...(options.tainted ? [QUOTE_ONLY_LINE] : []),
  ].join("\n");
}

/** Why an unquoted answer does not decide this card (`null` = it decides). */
export type UnquotedRefusal = "several_pending" | "tainted" | "not_last" | "answer_before_card";

export class GroupSendCards implements GroupSendConfirmer {
  private readonly open = new Map<string, OpenCard>();
  private readonly ttlMs: number;
  private readonly maxPending: number;

  constructor(private readonly deps: GroupSendCardsDeps) {
    this.ttlMs = deps.ttlMs ?? GROUP_CARD_TTL_MS;
    this.maxPending = deps.maxPending ?? GROUP_CARD_MAX_PENDING;
  }

  async confirm(request: GroupSendConfirmRequest, signal?: AbortSignal): Promise<GroupSendVerdict> {
    if (request.actor === "assistant" && (request.runId === null || !this.attended(request.runId))) {
      this.log("info", "group_card_refused", { reason: "unattended", action: request.action });
      return { kind: "refused", reason: "unattended" };
    }
    if (signal?.aborted) return { kind: "cancelled" };
    if (this.open.size >= this.maxPending) return { kind: "refused", reason: "too_many_pending" };

    const tainted = request.actor === "assistant" && request.runId !== null && this.tainted(request.runId);
    const id = `g${randomBytes(4).toString("hex")}`;
    const messageId = newSelfMessageId();
    let settled = false;
    let resolveVerdict!: (verdict: GroupSendVerdict) => void;
    const verdict = new Promise<GroupSendVerdict>((resolve) => {
      resolveVerdict = resolve;
    });
    let cancelTimer: () => void = () => undefined;
    const onAbort = (): void => {
      if (!this.open.has(id)) return;
      card.settle({ kind: "cancelled" });
      this.notice(
        `The request for the group ${request.groupLabel} was cancelled before your answer (the requester stopped). I sent nothing.`,
      );
    };
    const card: OpenCard = {
      id,
      request,
      messageId,
      sentAt: null,
      tainted,
      settle: (v) => {
        if (settled) return;
        settled = true;
        this.open.delete(id);
        cancelTimer();
        signal?.removeEventListener("abort", onAbort);
        this.log("info", "group_card_settled", { cardId: id, outcome: v.kind, action: request.action });
        resolveVerdict(v);
      },
    };
    // Registered BEFORE sending: the owner's answer may arrive before `sendSelfText` returns.
    this.open.set(id, card);
    // The media (copied file or forwarded message) goes before the card: the owner sees exactly what will go.
    if (request.preview) {
      try {
        const sendPreview = this.deps.sender.sendSelfGroupPreview;
        if (!sendPreview) throw new Error("no preview channel");
        const shown = await sendPreview.call(this.deps.sender, {
          preview: request.preview,
          messageId: newSelfMessageId(),
        });
        if (shown.outcome === "dry_run") throw new Error("dry run");
      } catch {
        card.settle({ kind: "refused", reason: "preview_not_sent" });
        return verdict;
      }
      if (settled) return verdict;
    }
    try {
      const sent = await this.deps.sender.sendSelfText({
        text: groupCardText(request, { tainted }),
        messageId,
        purpose: "notice",
      });
      if (sent.outcome === "dry_run") throw new Error("dry run");
      card.sentAt = sent.timestamp;
    } catch {
      card.settle({ kind: "refused", reason: "card_not_sent" });
      return verdict;
    }
    if (settled) return verdict;
    cancelTimer = this.deps.clock.setTimer(() => {
      if (!this.open.has(id)) return;
      card.settle({ kind: "expired" });
      this.notice(
        `The request for the group ${request.groupLabel} expired without an answer. I sent nothing.`,
      );
    }, this.ttlMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    this.log("info", "group_card_opened", {
      cardId: id,
      action: request.action,
      actor: request.actor,
      tainted,
      preview: request.preview?.type ?? null,
    });
    return verdict;
  }

  /** Open cards (for the interpreter and the daemon's card count). */
  briefs(): { id: string; messageId: string }[] {
    return [...this.open.values()].map((c) => ({ id: c.id, messageId: c.messageId }));
  }

  count(): number {
    return this.open.size;
  }

  /** Is there an open card requested by this run? (the run's idle clock does not kill it while the owner decides). */
  pendingForRun(runId: string): boolean {
    return [...this.open.values()].some((c) => c.request.runId === runId);
  }

  /**
   * Applies the owner's answer to an open card and returns the sentence for him. The id comes from the daemon
   * (digit, quote or validated interpreter); a card that is no longer open decides nothing.
   */
  answer(id: string, choice: GroupCardChoice): string {
    const card = this.open.get(id);
    if (!card) return "That group send request is no longer open. I sent nothing through it.";
    const group = card.request.groupLabel;
    switch (choice.kind) {
      case "yes":
        card.settle({ kind: "approved", contentHash: card.request.contentHash });
        return isAdmin(card.request.action)
          ? `Done, I am doing it now in the group ${group}.`
          : `Done, it is going to the group ${group} now, exactly as I showed it.`;
      case "no":
        card.settle({ kind: "declined" });
        return `All right, I sent nothing to the group ${group}.`;
      case "adjust": {
        const instruction = choice.instruction.trim().slice(0, ADJUST_MAX_CHARS);
        if (instruction === "")
          return "I did not understand the adjustment. Answer 1, 2 or write what to change.";
        card.settle({ kind: "adjust", instruction });
        return `Got it, I asked for the adjustment. The new text comes back for you to confirm before it goes to the group ${group}.`;
      }
    }
  }

  /**
   * Bare digit (1 or 2) with a group card open. It only decides when `unquotedRefusal` allows (only item waiting,
   * last daemon output in the chat, sent before the owner's message, run without third-party content); otherwise
   * it asks for the quote instead of deciding by mistake. Without `owner`, it never decides.
   */
  matchDigit(text: string, otherOpen: number, owner?: OwnerMessageRef): (() => Promise<string>) | null {
    if (this.open.size === 0) return null;
    const cls = classifyReply(text);
    if (cls === ReplyClass.NotAReply) return null;
    const only = this.open.size === 1 ? [...this.open.values()][0] : undefined;
    const refusal = only ? this.refusalFor(only, otherOpen, owner) : "several_pending";
    if (only === undefined || refusal !== null) {
      const total = this.open.size + otherOpen;
      return async () => this.quoteHint(refusal ?? "several_pending", total);
    }
    return async () => this.answer(only.id, { kind: cls === ReplyClass.Yes ? "yes" : "no" });
  }

  /**
   * An answer WITHOUT a quote (bare digit or free words read by the interpreter) to this card: `null` when it
   * decides; otherwise the reason. A closed card counts as several pending (it does not decide).
   */
  unquotedRefusal(id: string, otherOpen: number, owner?: OwnerMessageRef): UnquotedRefusal | null {
    const card = this.open.get(id);
    if (!card) return "several_pending";
    return this.refusalFor(card, otherOpen, owner);
  }

  /** Sentence to the owner when an unquoted answer does not decide. */
  quoteHint(reason: UnquotedRefusal, total: number): string {
    switch (reason) {
      case "several_pending":
        return `There are ${total} requests waiting for your answer. Answer by quoting the request message (swipe to reply) with 1 or 2.`;
      case "tainted":
        return "This group send request came from other people's content, so only an answer quoting the card (swipe to reply) with 1, 2 or the adjustment counts. I sent nothing.";
      case "not_last":
      case "answer_before_card":
        return "Other messages arrived after the group send request, so I am not sure what you answered. Answer by quoting the card (swipe to reply) with 1, 2 or the adjustment. I sent nothing.";
    }
  }

  /** Is the quote this card's message? */
  isCardMessage(id: string, quotedMessageId: string | null): boolean {
    return quotedMessageId !== null && this.open.get(id)?.messageId === quotedMessageId;
  }

  /** A digit quoting the message of a group card. Free text quoting the card goes to the interpreter (`null`). */
  matchQuoted(text: string, quotedMessageId: string): (() => Promise<string>) | null {
    const card = [...this.open.values()].find((c) => c.messageId === quotedMessageId);
    if (!card) return null;
    const cls = classifyReply(text);
    if (cls === ReplyClass.NotAReply) return null;
    return async () => this.answer(card.id, { kind: cls === ReplyClass.Yes ? "yes" : "no" });
  }

  /** The assistant stopped: every open request ends without a send. */
  cancelAll(): void {
    for (const card of [...this.open.values()]) card.settle({ kind: "cancelled" });
  }

  private refusalFor(card: OpenCard, otherOpen: number, owner?: OwnerMessageRef): UnquotedRefusal | null {
    if (this.open.size !== 1 || otherOpen !== 0) return "several_pending";
    if (
      card.tainted ||
      (card.request.runId !== null && card.request.actor === "assistant" && this.tainted(card.request.runId))
    )
      return "tainted";
    if (owner === undefined || card.sentAt === null || !(card.sentAt < owner.timestamp))
      return "answer_before_card";
    let last: string | null = null;
    try {
      last = this.deps.lastSelfOutputBefore?.(owner) ?? null;
    } catch {
      last = null;
    }
    return last === card.messageId ? null : "not_last";
  }

  private tainted(runId: string): boolean {
    if (!this.deps.runTainted) return true;
    try {
      return this.deps.runTainted(runId);
    } catch {
      return true;
    }
  }

  private attended(runId: string): boolean {
    try {
      return this.deps.runAttended(runId);
    } catch {
      return false;
    }
  }

  private notice(text: string): void {
    this.deps.sender
      .sendSelfText({ text, messageId: newSelfMessageId(), purpose: "notice" })
      .catch(() => this.log("warn", "group_card_notice_failed", {}));
  }

  private log(level: "info" | "warn", event: string, fields: Record<string, unknown>): void {
    try {
      this.deps.logger?.[level]({ event, ...fields }, "group send card");
    } catch {
      // Logging never breaks a decision.
    }
  }
}
