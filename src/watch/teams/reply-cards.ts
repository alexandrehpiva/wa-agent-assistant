/**
 * Approval card for a Teams reply. A watch job with the `suggest_reply` action on a Teams chat sends the owner, in the
 * self chat, the suggestion and right after it THIS card, built by the daemon (never by the model): account, owner
 * label and the tail of the chat id, chat kind (a group gets a warning that it goes to several people) and the EXACT
 * text that will go out, as a JSON string (a line break in the draft cannot forge a reply line). The text is stored
 * with the draft and that exact text is what is sent; nothing is rebuilt later.
 *
 * Only this module calls `teams send`, and only from `answer` with `yes`, which is reached only by an owner reply in
 * the self chat tied to an open card (structural id): the digit 1 with the card as the only item waiting and the
 * daemon's last output, the digit quoting the card, or the owner's words read by the tool-less card interpreter and
 * checked here in the same order. No assistant tool, no model run and no third-party text reaches this point.
 *
 * Replies: `1`/yes sends the text once; `2`/no discards it; anything else in his words is an adjustment: nothing goes
 * out, the draft is closed and a NEW card comes with the new text (the whole text he wrote, checked literally against
 * his message, or a draft redone by the same tool-less run). The owner never approves text he has not seen.
 *
 * The send result is decided by code: sent = short notice; destination outside the Teams CLI's approved list = the
 * exact command for the owner to approve it in the Terminal (the daemon never approves anything) and the draft stays
 * valid until the deadline; other refusals = fixed notice, no retry; uncertain (network, timeout, restart in the
 * middle) = never resent, and the owner is asked to check on Teams.
 */

import { newSelfMessageId } from "../../agent/approvals/late-reply-notice.js";
import { classifyReply, ReplyClass } from "../../agent/approvals/reply-grammar.js";
import { CARD_REPLY_MAX_CHARS } from "../../agent/cards/interpreter.js";
import type { Clock, SelfChatSender } from "../../core/agent-ports.js";
import { sanitizeOutboundText } from "../../core/sanitize-outbound.js";
import { safe, shellQuote, watchHeader } from "../text.js";
import type { TeamsSender, TeamsSendResult } from "./contract.js";
import {
  type SqliteTeamsReplyStore,
  TEAMS_REPLY_OUTCOMES,
  type TeamsChatKind,
  type TeamsReplyRow,
} from "./reply-store.js";

/** Card deadline: 30 minutes. */
export const TEAMS_REPLY_TTL_MS = 30 * 60_000;
/** Trailing characters of the chat id shown on the card (the full id never goes to the chat). */
const CHAT_TAIL_CHARS = 6;
/** Cap on the owner's words carried into the redraft. */
const ADJUST_MAX_CHARS = 2_000;

/** The owner message that answers (id and time, from the database). */
export interface OwnerMessageRef {
  messageId: string;
  /** Epoch ms. */
  timestamp: number;
}

/** An already-read reply (digit, quote or validated interpreter). `text`: the whole text the owner wrote. */
export type TeamsReplyChoice =
  | { kind: "yes" }
  | { kind: "no" }
  | { kind: "adjust"; instruction: string; text?: string };

/** Why a reply without a quote does not decide this card (`null` = it decides). */
export type TeamsReplyRefusal = "several_pending" | "not_last" | "answer_before_card";

/** What to open: the exact draft and where it came from. */
export interface TeamsReplyOpen {
  jobId: string;
  jobName: string;
  account: string;
  chatId: string;
  label: string;
  kind: TeamsChatKind;
  draft: string;
  burst: { firstAt: number; lastAt: number; count: number };
  /** First line of the card when it replaces another one (adjustment). */
  intro?: string;
}

/** Request to redo the draft with the owner's adjustment (the tool-less run, with the context re-read). */
export interface TeamsRedraftRequest {
  jobId: string;
  account: string;
  chatId: string;
  burst: { firstAt: number; lastAt: number; count: number };
  previousDraft: string;
  instruction: string;
}

export type TeamsRedraftResult = { kind: "drafted"; draft: string } | { kind: "failed" };

export interface TeamsReplyCardsDeps {
  store: SqliteTeamsReplyStore;
  sender: Pick<SelfChatSender, "sendSelfText">;
  teams: TeamsSender;
  clock: Clock;
  /**
   * Id of the daemon's last output in the self chat up to the time of the owner's message (output ledger), not counting
   * itself. `null` or absent = unknown: a reply without a quote does not decide (it asks for the quote).
   */
  lastSelfOutputBefore?(owner: OwnerMessageRef): string | null;
  /** Redoes the draft with the adjustment; absent = the adjustment only closes the card and asks to reply on Teams. */
  redraft?(request: TeamsRedraftRequest): Promise<TeamsRedraftResult>;
  ttlMs?: number;
  logger?: { info(obj: object, msg?: string): void; warn(obj: object, msg?: string): void };
}

/** Command the owner runs to approve the destination in the Teams CLI (confirmed with his authenticator). */
export function allowCommand(account: string, chatId: string): string {
  return `teams allow add ${shellQuote(chatId)} --account ${account}`;
}

function chatLine(row: Pick<TeamsReplyRow, "account" | "chatId" | "label" | "kind">): string {
  const kind = row.kind === "group" ? "group" : "conversation";
  return `Account ${row.account}, chat ${safe(row.label)} (${kind}, id ending in ${row.chatId.slice(-CHAT_TAIL_CHARS)}).`;
}

/** Card text, entirely built by the daemon. The draft goes as a JSON string, exactly as it will be sent. */
export function teamsReplyCardText(
  row: Pick<TeamsReplyRow, "jobName" | "account" | "chatId" | "label" | "kind">,
  draft: string,
  intro?: string,
  ttlMs: number = TEAMS_REPLY_TTL_MS,
): string {
  const lines = [
    `${watchHeader({ name: row.jobName })} ${intro ?? "Reply on Teams? Nothing has been sent yet."}`,
    chatLine(row),
  ];
  if (row.kind === "group")
    lines.push("Warning: this is a group, the message goes to everyone in this chat.");
  lines.push("", "This exact text will be sent (between the quotes):", JSON.stringify(draft), "");
  lines.push("The text was written by the AI from other people's messages; check it first.");
  if (draft.includes("[confirm]"))
    lines.push('The text has "[confirm]": write the adjustment before sending.');
  lines.push(`Send it? 1 sends, 2 does not send, or write the adjustment. Valid for ${validityText(ttlMs)}.`);
  return lines.join("\n");
}

/** Card deadline in words, from the configured deadline (rounded up: never promises less). */
export function validityText(ttlMs: number): string {
  const minutes = Math.max(1, Math.ceil(ttlMs / 60_000));
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return hours === 1 ? "1 hour" : `${hours} hours`;
  }
  return minutes === 1 ? "1 minute" : `${minutes} minutes`;
}

/** Fixed sentence for each Teams CLI refusal (by code, never by the error text). */
function refusedText(label: string, code: string): string {
  const where = `on Teams (${safe(label)})`;
  switch (code) {
    case "send_disabled":
      return `Not sent ${where}: sending is turned off in the Teams CLI (send.enabled). Nothing went out; reply directly on Teams.`;
    case "rate_limited":
      return `Not sent ${where}: the Teams CLI reached its hourly send limit. Nothing went out; reply directly on Teams.`;
    case "NOT_LOGGED_IN":
    case "AUTH_ERROR":
      return `Not sent ${where}: the Teams login for that account expired. Nothing went out; only you can log in again in the Terminal, then reply directly on Teams.`;
    default:
      return `Not sent ${where}: the Teams CLI refused (${code}). Nothing went out; reply directly on Teams.`;
  }
}

export class TeamsReplyCards {
  private readonly ttlMs: number;
  private readonly timers = new Map<string, () => void>();

  constructor(private readonly deps: TeamsReplyCardsDeps) {
    this.ttlMs = deps.ttlMs ?? TEAMS_REPLY_TTL_MS;
  }

  /**
   * Start (and restart): a send that was in the middle becomes uncertain with a notice and is never resent; an overdue
   * pending draft expires with a notice; the rest gets its deadline timer back.
   */
  start(): void {
    const now = this.deps.clock.now();
    for (const row of this.deps.store.interruptedSends(now)) {
      this.log("warn", "teams_reply_interrupted", { draftId: row.id });
      this.notice(
        `I don't know whether the reply ${this.where(row)} went out: the daemon stopped in the middle of sending. Check on Teams; I will not send it again.`,
      );
    }
    for (const row of this.deps.store.overdue(now)) this.expire(row.id);
    for (const row of this.deps.store.pending(now)) this.arm(row);
  }

  /** The assistant stopped: the timers stop (the draft stays in the database and expires on the next start). */
  stop(): void {
    for (const cancel of this.timers.values()) cancel();
    this.timers.clear();
  }

  /**
   * Stores the draft and sends the card. The draft is recorded BEFORE the send (the reply can arrive before the send
   * returns) and only counts as "sent before the reply" once WhatsApp returns the timestamp. `false` = the card did not
   * go out (nothing stays pending).
   */
  async open(input: TeamsReplyOpen): Promise<boolean> {
    // The self chat shows the text through the outbound sanitizer: the draft is stored in the form the owner will see.
    const draft = sanitizeOutboundText(input.draft).trim();
    if (draft === "") return false;
    const messageId = newSelfMessageId();
    const now = this.deps.clock.now();
    const row = this.deps.store.create({
      jobId: input.jobId,
      jobName: input.jobName,
      account: input.account,
      chatId: input.chatId,
      label: input.label,
      kind: input.kind,
      draftText: draft,
      cardMessageId: messageId,
      burst: input.burst,
      now,
      ttlMs: this.ttlMs,
    });
    const text = teamsReplyCardText(row, draft, input.intro, this.ttlMs);
    // The card must appear in the owner's chat exactly as built (otherwise he does not see the exact text).
    if (sanitizeOutboundText(text) !== text) {
      this.deps.store.closePending(row.id, "failed", TEAMS_REPLY_OUTCOMES.cardNotSent, now);
      this.log("warn", "teams_reply_card_not_displayable", { draftId: row.id });
      return false;
    }
    try {
      const sent = await this.deps.sender.sendSelfText({ text, messageId, purpose: "notice" });
      if (sent.outcome === "dry_run") throw new Error("dry run");
      this.deps.store.markCardSent(row.id, sent.timestamp);
    } catch {
      this.deps.store.closePending(row.id, "failed", TEAMS_REPLY_OUTCOMES.cardNotSent, this.deps.clock.now());
      this.log("warn", "teams_reply_card_not_sent", { draftId: row.id });
      return false;
    }
    this.arm(row);
    this.log("info", "teams_reply_card_opened", { draftId: row.id, account: row.account, kind: row.kind });
    return true;
  }

  /** Open cards (id and card message), for the interpreter and the daemon's card count. */
  briefs(): { id: string; messageId: string }[] {
    return this.deps.store
      .pending(this.deps.clock.now())
      .map((r) => ({ id: r.id, messageId: r.cardMessageId }));
  }

  count(): number {
    return this.deps.store.pending(this.deps.clock.now()).length;
  }

  /** Is the quote the message of this open card? */
  isCardMessage(id: string, quotedMessageId: string | null): boolean {
    if (quotedMessageId === null) return false;
    return this.openRow(id)?.cardMessageId === quotedMessageId;
  }

  /**
   * Bare digit (1 or 2) with a Teams card open. It only decides when the card is the ONLY item waiting, the daemon's
   * LAST output in the self chat and was sent BEFORE the owner's message; otherwise it asks for the quote. Without
   * `owner`, it never decides.
   */
  matchDigit(
    text: string,
    otherOpen: number,
    owner?: OwnerMessageRef,
  ): (() => Promise<string | null>) | null {
    const open = this.deps.store.pending(this.deps.clock.now());
    if (open.length === 0) return null;
    const cls = classifyReply(text);
    if (cls === ReplyClass.NotAReply) return null;
    const only = open.length === 1 ? open[0] : undefined;
    const refusal = only ? this.refusalFor(only, open.length, otherOpen, owner) : "several_pending";
    if (only === undefined || refusal !== null) {
      const total = open.length + otherOpen;
      return async () => this.quoteHint(refusal ?? "several_pending", total);
    }
    return async () => this.answer(only.id, { kind: cls === ReplyClass.Yes ? "yes" : "no" });
  }

  /**
   * Digit quoting the message of an open Teams card. Free text quoting the card goes to the interpreter; text too long
   * for it (by length, never by content) gets a notice, decides nothing and the card stays open.
   */
  matchQuoted(text: string, quotedMessageId: string): (() => Promise<string | null>) | null {
    const row = this.deps.store
      .pending(this.deps.clock.now())
      .find((r) => r.cardMessageId === quotedMessageId);
    if (!row) return null;
    const cls = classifyReply(text);
    if (cls === ReplyClass.NotAReply) {
      if (text.trim().length <= CARD_REPLY_MAX_CHARS) return null;
      return async () =>
        `Text too long for me to read as an adjustment to the Teams card (${safe(row.label)}). I sent nothing and the card stays open: quote the card and answer 2, send a shorter adjustment, or reply directly on Teams.`;
    }
    return async () => this.answer(row.id, { kind: cls === ReplyClass.Yes ? "yes" : "no" });
  }

  /**
   * Reply in words read by the card interpreter for card `id`. Without quoting the card, the same order as the bare
   * digit applies; otherwise it asks for the quote. `choice.text` (the whole text written by the owner) is only used
   * if it appears literally in his message.
   */
  async answerInterpreted(
    id: string,
    choice: { kind: "yes" | "no" | "adjust"; text?: string },
    input: { text: string; messageId: string; timestamp: number; quotedMessageId: string | null },
    otherOpen: number,
  ): Promise<string | null> {
    // Race: the card closed (expired, was answered or is being sent) between the read and this reply.
    if (this.openRow(id) === null) return this.closedReply(id);
    if (!this.isCardMessage(id, input.quotedMessageId)) {
      const refusal = this.unquotedRefusal(id, otherOpen, {
        messageId: input.messageId,
        timestamp: input.timestamp,
      });
      if (refusal !== null) return this.quoteHint(refusal, this.count() + otherOpen);
    }
    if (choice.kind !== "adjust") return this.answer(id, { kind: choice.kind });
    const own = choice.text?.trim() ?? "";
    return this.answer(id, {
      kind: "adjust",
      instruction: input.text,
      ...(own !== "" && input.text.includes(own) ? { text: own } : {}),
    });
  }

  /** Reply without a quote to this card: `null` when it decides; otherwise the reason. A closed card does not decide. */
  unquotedRefusal(id: string, otherOpen: number, owner?: OwnerMessageRef): TeamsReplyRefusal | null {
    const row = this.openRow(id);
    if (!row) return "several_pending";
    return this.refusalFor(row, this.count(), otherOpen, owner);
  }

  /** Sentence to the owner when a reply without a quote does not decide. */
  quoteHint(reason: TeamsReplyRefusal, total: number): string {
    switch (reason) {
      case "several_pending":
        return `${total} requests are waiting for your reply. Reply by quoting the card (swipe to reply) with 1, 2 or the adjustment. I sent nothing on Teams.`;
      case "not_last":
      case "answer_before_card":
        return "Other messages arrived after the Teams card, so I am not sure what you are replying to. Reply by quoting the card (swipe to reply) with 1, 2 or the adjustment. I sent nothing on Teams.";
    }
  }

  /**
   * Applies the reply to card `id` and returns the sentence for the owner (`null` when the module already spoke to him,
   * on an adjustment, so the new card is the last output). Only `yes` sends, once: the database reservation
   * (pending -> sending) comes before the CLI.
   */
  async answer(id: string, choice: TeamsReplyChoice): Promise<string | null> {
    const now = this.deps.clock.now();
    const row = this.deps.store.get(id);
    if (!row) return "That Teams card no longer exists. I sent nothing.";
    if (choice.kind === "yes") return this.send(row);
    if (row.state !== "pending" || row.expiresAt <= now)
      return `That Teams card (${safe(row.label)}) is no longer open. I sent nothing through it.`;
    if (choice.kind === "no") {
      if (!this.deps.store.closePending(row.id, "cancelled", TEAMS_REPLY_OUTCOMES.declined, now))
        return `That Teams card (${safe(row.label)}) is no longer open. I sent nothing through it.`;
      this.disarm(row.id);
      this.log("info", "teams_reply_declined", { draftId: row.id });
      return `All right, I sent nothing on Teams (${safe(row.label)}).`;
    }
    return this.adjust(row, choice);
  }

  private async send(row: TeamsReplyRow): Promise<string> {
    const now = this.deps.clock.now();
    const closed = `That Teams card (${safe(row.label)}) is no longer open. I sent nothing through it.`;
    if (row.state === "sending")
      return `I am already sending that reply ${this.where(row)}; I will not send it again.`;
    if (row.state === "sent")
      return `That reply already went out ${this.where(row)}; I will not send it again.`;
    const text = this.deps.store.claimSend(row.id, now);
    if (text === null) return closed;
    let result: TeamsSendResult;
    try {
      result = await this.deps.teams.send(row.account, row.chatId, text);
    } catch (error) {
      // Error before the CLI ran (input outside the format): nothing went out.
      const code = (error as { code?: unknown } | null)?.code;
      result = { outcome: "refused", code: typeof code === "string" ? code : "INVALID_INPUT" };
    }
    const at = this.deps.clock.now();
    switch (result.outcome) {
      case "sent":
        this.deps.store.finishSend(row.id, "sent", TEAMS_REPLY_OUTCOMES.sent, null, at);
        this.disarm(row.id);
        this.log("info", "teams_reply_sent", { draftId: row.id, account: row.account });
        return `Sent on Teams (${safe(row.label)}).`;
      case "target_not_approved":
        return this.notApproved(row, at);
      case "refused":
        this.deps.store.finishSend(row.id, "failed", TEAMS_REPLY_OUTCOMES.refused, result.code, at);
        this.disarm(row.id);
        this.log("warn", "teams_reply_refused", { draftId: row.id, code: result.code });
        return refusedText(row.label, result.code);
      case "uncertain":
        this.deps.store.finishSend(row.id, "failed", TEAMS_REPLY_OUTCOMES.uncertain, result.code, at);
        this.disarm(row.id);
        this.log("warn", "teams_reply_uncertain", { draftId: row.id, code: result.code });
        return `I don't know whether the reply ${this.where(row)} went out (${result.code}). Check on Teams; I will not send it again.`;
    }
  }

  /** Destination outside the Teams CLI's approved list: the owner approves it in the Terminal; the draft stays valid until the deadline. */
  private notApproved(row: TeamsReplyRow, at: number): string {
    this.deps.store.releaseSend(row.id, TEAMS_REPLY_OUTCOMES.notApproved);
    this.log("info", "teams_reply_target_not_approved", { draftId: row.id, account: row.account });
    if (row.expiresAt <= at) {
      this.expire(row.id);
      return `Not sent: that chat is not approved in the Teams CLI yet, and the card expired in the meantime. Nothing went out.`;
    }
    return [
      `Not sent: that chat ${this.where(row)} is not on the Teams CLI's approved list yet. Nothing went out.`,
      "To allow it, run this in the Terminal (the CLI asks for your authenticator code):",
      allowCommand(row.account, row.chatId),
      "Then answer 1 quoting the card; it is valid until the deadline.",
    ].join("\n");
  }

  /**
   * Adjustment: nothing goes out and the draft is closed. With the whole text written by the owner, the new card
   * comes right away, without a model; otherwise the notice goes first and the redone draft arrives later in a new
   * card (which becomes the last output, so a bare "1" counts). Returns `null`: the sentences were already said here,
   * in the right order.
   */
  private async adjust(
    row: TeamsReplyRow,
    choice: { kind: "adjust"; instruction: string; text?: string },
  ): Promise<string | null> {
    const instruction = choice.instruction.trim().slice(0, ADJUST_MAX_CHARS);
    if (instruction === "")
      return "I did not understand the adjustment. Answer 1, 2 or write what to change.";
    const previous = row.draftText ?? "";
    const now = this.deps.clock.now();
    if (!this.deps.store.closePending(row.id, "cancelled", TEAMS_REPLY_OUTCOMES.adjusted, now))
      return `That Teams card (${safe(row.label)}) is no longer open. I sent nothing through it.`;
    this.disarm(row.id);
    this.log("info", "teams_reply_adjusted", { draftId: row.id, ownText: choice.text !== undefined });
    const base = {
      jobId: row.jobId,
      jobName: row.jobName,
      account: row.account,
      chatId: row.chatId,
      label: row.label,
      kind: row.kind,
      burst: row.burst,
    };
    if (choice.text !== undefined) {
      const opened = await this.open({
        ...base,
        draft: choice.text,
        intro:
          "All right, I did not send the previous text. New text, as you wrote it; nothing has been sent yet.",
      });
      return opened
        ? null
        : "I could not build the card with your text. Nothing went out; reply directly on Teams.";
    }
    const redraft = this.deps.redraft;
    if (!redraft) return "All right, I sent nothing. Reply directly on Teams.";
    await this.say(
      "All right, I sent nothing. I will redo the text with your adjustment and send you a new card.",
    );
    void (async () => {
      let result: TeamsRedraftResult;
      try {
        result = await redraft({
          jobId: row.jobId,
          account: row.account,
          chatId: row.chatId,
          burst: row.burst,
          previousDraft: previous,
          instruction,
        });
      } catch {
        result = { kind: "failed" };
      }
      const opened =
        result.kind === "drafted" &&
        (await this.open({
          ...base,
          draft: result.draft,
          intro: "Text redone with your adjustment. Nothing has been sent yet.",
        }));
      if (!opened) {
        this.log("warn", "teams_reply_redraft_failed", { draftId: row.id });
        this.notice(
          `I could not redo the text ${this.where(row)} safely. Nothing went out; reply directly on Teams.`,
        );
      }
    })();
    return null;
  }

  private refusalFor(
    row: TeamsReplyRow,
    openCount: number,
    otherOpen: number,
    owner?: OwnerMessageRef,
  ): TeamsReplyRefusal | null {
    if (openCount !== 1 || otherOpen !== 0) return "several_pending";
    if (owner === undefined || row.cardSentAt === null || !(row.cardSentAt < owner.timestamp))
      return "answer_before_card";
    let last: string | null = null;
    try {
      last = this.deps.lastSelfOutputBefore?.(owner) ?? null;
    } catch {
      last = null;
    }
    return last === row.cardMessageId ? null : "not_last";
  }

  /** Sentence when a reply reaches a card that is no longer open. Nothing is sent here. */
  private closedReply(id: string): string {
    const row = this.deps.store.get(id);
    if (!row) return "That Teams card no longer exists. I sent nothing.";
    if (row.state === "sending")
      return `I am already sending that reply ${this.where(row)}; I will not send it again.`;
    if (row.state === "sent")
      return `That reply already went out ${this.where(row)}; I will not send it again.`;
    return `That Teams card (${safe(row.label)}) is no longer open. I sent nothing through it.`;
  }

  private openRow(id: string): TeamsReplyRow | null {
    const row = this.deps.store.get(id);
    return row && row.state === "pending" && row.expiresAt > this.deps.clock.now() ? row : null;
  }

  private where(row: Pick<TeamsReplyRow, "label">): string {
    return `on Teams (${safe(row.label)})`;
  }

  private arm(row: TeamsReplyRow): void {
    this.disarm(row.id);
    const delay = Math.max(0, row.expiresAt - this.deps.clock.now());
    this.timers.set(
      row.id,
      this.deps.clock.setTimer(() => {
        this.timers.delete(row.id);
        this.expire(row.id);
      }, delay),
    );
  }

  private disarm(id: string): void {
    this.timers.get(id)?.();
    this.timers.delete(id);
  }

  private expire(id: string): void {
    const row = this.deps.store.get(id);
    if (!row) return;
    if (!this.deps.store.closePending(id, "expired", TEAMS_REPLY_OUTCOMES.expired, this.deps.clock.now()))
      return;
    this.disarm(id);
    this.log("info", "teams_reply_expired", { draftId: id });
    this.notice(`The reply card ${this.where(row)} expired without an answer. I sent nothing.`);
  }

  /** Speaks to the owner and waits for the send (order guaranteed); a failure only becomes a log. */
  private async say(text: string): Promise<void> {
    try {
      await this.deps.sender.sendSelfText({ text, messageId: newSelfMessageId(), purpose: "notice" });
    } catch {
      this.log("warn", "teams_reply_notice_failed", {});
    }
  }

  private notice(text: string): void {
    this.deps.sender
      .sendSelfText({ text, messageId: newSelfMessageId(), purpose: "notice" })
      .catch(() => this.log("warn", "teams_reply_notice_failed", {}));
  }

  private log(level: "info" | "warn", event: string, fields: Record<string, unknown>): void {
    try {
      this.deps.logger?.[level]({ event, ...fields }, "teams reply card");
    } catch {
      // Logging never breaks a decision.
    }
  }
}
