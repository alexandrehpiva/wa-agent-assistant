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
  OpenGroupCardFacts,
  SelfChatSender,
} from "../../core/agent-ports.js";
import type { ActorKind } from "../../core/types.js";
import { t } from "../../i18n/index.js";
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
  /** When the card expires (epoch ms); `null` until the card is in the owner's chat and its timer runs. */
  expiresAt: number | null;
  settle(verdict: GroupSendVerdict): void;
}

const HEADERS: Readonly<Record<GroupSendAction, (group: string) => string>> = {
  send_text: (g) => t("agentChat.groupSendCards.headers.sendText", { group: g }),
  send_media: (g) => t("agentChat.groupSendCards.headers.sendText", { group: g }),
  send_location: (g) => t("agentChat.groupSendCards.headers.sendText", { group: g }),
  send_contact: (g) => t("agentChat.groupSendCards.headers.sendText", { group: g }),
  send_poll: (g) => t("agentChat.groupSendCards.headers.sendText", { group: g }),
  send_forward: (g) => t("agentChat.groupSendCards.headers.forward", { group: g }),
  send_edit: (g) => t("agentChat.groupSendCards.headers.edit", { group: g }),
  send_delete: (g) => t("agentChat.groupSendCards.headers.delete", { group: g }),
  react: (g) => t("agentChat.groupSendCards.headers.react", { group: g }),
  group_create: (g) => t("agentChat.groupSendCards.headers.create", { group: g }),
  group_update: (g) => t("agentChat.groupSendCards.headers.update", { group: g }),
  group_participants: (g) => t("agentChat.groupSendCards.headers.participants", { group: g }),
  group_leave: (g) => t("agentChat.groupSendCards.headers.leave", { group: g }),
};

/**
 * Who is asking. The daemon knows the assistant and the daemon itself; MCP, terminal and session are what the
 * client ITSELF declared in the connection header (this is not authentication), and the card says so.
 */
function actorWords(actor: ActorKind | "daemon"): string {
  switch (actor) {
    case "assistant":
      return t("agentChat.groupSendCards.actors.assistant");
    case "mcp":
      return t("agentChat.groupSendCards.actors.mcp");
    case "cli":
      return t("agentChat.groupSendCards.actors.cli");
    case "session":
      return t("agentChat.groupSendCards.actors.session");
    case "daemon":
      return t("agentChat.groupSendCards.actors.daemon");
  }
}

/** Card warning for a request made by a run that read third-party content (same sentence as the approval request). */
export const groupCardTaintWarning = (): string => t("agentChat.groupSendCards.taintWarning");
/** How to answer when a bare digit does not count. */
const quoteOnlyLine = (): string => t("agentChat.groupSendCards.quoteOnlyLine");

function isAdmin(action: GroupSendAction): boolean {
  return action.startsWith("group_");
}

/** What the card opens with (the group and the verb), without the closing colon: the title of its page in the panel. */
export function groupCardTitle(request: Pick<GroupSendConfirmRequest, "action" | "groupLabel">): string {
  return HEADERS[request.action](request.groupLabel).replace(/[:.]\s*$/, "");
}

/** Who asked, in the words of the card (what a client itself declared when it is not the assistant). */
export function groupCardRequester(actor: ActorKind | "daemon"): string {
  return actorWords(actor);
}

/** Does the action change the group itself (create, rename, members, leave) rather than send something to it? */
export function isGroupAdminAction(action: GroupSendAction): boolean {
  return isAdmin(action);
}

/** Card text: group (with disambiguator and same-name warning), exact content, who asked and the three answers. */
export function groupCardText(request: GroupSendConfirmRequest, options: { tainted?: boolean } = {}): string {
  const header = HEADERS[request.action](request.groupLabel);
  const ask = isAdmin(request.action)
    ? t("agentChat.groupSendCards.askAdmin")
    : t("agentChat.groupSendCards.askSend");
  return [
    header,
    ...(request.groupWarning ? [request.groupWarning] : []),
    ...(request.action === "group_leave" ? [] : ["", request.body]),
    "",
    t("agentChat.groupSendCards.requestedBy", { actor: actorWords(request.actor) }),
    ...(options.tainted ? [groupCardTaintWarning()] : []),
    t("agentChat.groupSendCards.answerLine", { ask }),
    ...(options.tainted ? [quoteOnlyLine()] : []),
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
      this.notice(t("agentChat.groupSendCards.cancelled", { group: request.groupLabel }));
    };
    const card: OpenCard = {
      id,
      request,
      messageId,
      sentAt: null,
      tainted,
      expiresAt: null,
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
    card.expiresAt = this.deps.clock.now() + this.ttlMs;
    cancelTimer = this.deps.clock.setTimer(() => {
      if (!this.open.has(id)) return;
      card.settle({ kind: "expired" });
      this.notice(t("agentChat.groupSendCards.expired", { group: request.groupLabel }));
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

  /**
   * The cards that wait for the owner (already in his chat, with their deadline), as one line of what the daemon will do
   * (the same header the card opens with, without the content) for the panel mirror, which notifies him.
   */
  openRequests(): { id: string; label: string; expiresAt: number }[] {
    const out: { id: string; label: string; expiresAt: number }[] = [];
    for (const card of this.open.values()) {
      if (card.expiresAt === null) continue;
      out.push({ id: card.id, label: groupCardTitle(card.request), expiresAt: card.expiresAt });
    }
    return out;
  }

  /** The open card with its real request, for the panel's detail page; `null` when it is not open (or not yet in the chat). */
  describeOpen(id: string): OpenGroupCardFacts | null {
    const card = this.open.get(id);
    if (!card || card.expiresAt === null) return null;
    return { id, request: card.request, tainted: card.tainted, expiresAt: card.expiresAt };
  }

  /**
   * The owner is adjusting the request with the assistant: the requester gets the fixed verdict (nothing was sent, do not
   * repeat it, wait). `false` when the card is not open.
   */
  cancelForAdjust(id: string): boolean {
    const card = this.open.get(id);
    if (!card) return false;
    card.settle({ kind: "adjust_with_assistant" });
    return true;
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
    if (!card) return t("agentChat.groupSendCards.noLongerOpen");
    const group = card.request.groupLabel;
    switch (choice.kind) {
      case "yes":
        card.settle({ kind: "approved", contentHash: card.request.contentHash });
        return isAdmin(card.request.action)
          ? t("agentChat.groupSendCards.doingNow", { group })
          : t("agentChat.groupSendCards.goingNow", { group });
      case "no":
        card.settle({ kind: "declined" });
        return t("agentChat.groupSendCards.declined", { group });
      case "adjust": {
        const instruction = choice.instruction.trim().slice(0, ADJUST_MAX_CHARS);
        if (instruction === "") return t("agentChat.groupSendCards.adjustNotUnderstood");
        card.settle({ kind: "adjust", instruction });
        return t("agentChat.groupSendCards.adjustAsked", { group });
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
        return t("agentChat.groupSendCards.severalPending", { total });
      case "tainted":
        return t("agentChat.groupSendCards.tainted");
      case "not_last":
      case "answer_before_card":
        return t("agentChat.groupSendCards.notLast");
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
