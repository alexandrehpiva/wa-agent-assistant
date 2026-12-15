/**
 * The web channel behind the channel interface (ADR 0005). `deliver` stores what the assistant says in the web
 * conversation and publishes it to the journal; `onTurnEvent` turns the pipeline's turn events into the chat events of
 * the contract; `quoteOf` reads a quoted message from the chat's own history, so a quote works when the original has left
 * the model's context.
 *
 * Text deltas are batched for 80 ms (the panel relays them as they come). The adapter keeps the text of the running
 * turn so a client that connects mid-turn gets it as one snapshot. Nothing here reads the words of a message.
 */
import {
  type Attention,
  CHAT_LIMITS,
  CHAT_STREAM,
  type ChatCard,
  ChatCardKind,
  type ChatMessage,
  ChatNoticeCode,
  ChatRole,
  type FileRef,
  type QuotedText,
  WEB_CONVERSATION_ID,
} from "@wa-agent/contracts";
import type { Clock } from "../core/agent-ports.js";
import type {
  ChannelAdapter,
  ChannelCapabilities,
  DeliveryReceipt,
  MessageRef,
  OutboundItem,
  TurnEvent,
} from "../core/channel-ports.js";
import type { ChannelStores } from "../core/channel-store.js";
import { WaError } from "../core/types.js";
import type { ChatJournal, RunningTurnSnapshot } from "./journal.js";
import { excerptOf } from "./text.js";
import { noopWebChannelLogger, type WebChannelLogger } from "./types.js";

export const WEB_CAPABILITIES: ChannelCapabilities = {
  format: "markdown",
  maxPartChars: null,
  streaming: true,
  buttons: true,
  files: true,
  voiceOut: false,
};

/** Turns remembered so a late `queued` is not published after the turn already started. */
const SEEN_TURNS_LIMIT = 200;

export interface WebChannelAdapterDeps {
  stores: Pick<ChannelStores, "channelMessages" | "conversations" | "channelFiles">;
  journal: ChatJournal;
  clock: Clock;
  logger?: WebChannelLogger;
  /**
   * Did the turn that wrote an assistant message read third-party text? `null` or absent means unknown, which a quote
   * treats as tainted (the same rule the WhatsApp quote follows for a run it cannot find).
   */
  isTurnTainted?: (turnId: string) => boolean | null;
}

interface RunningTurn {
  turnId: string;
  /** All the text written so far, as the clients have it (or will have it after the next flush). */
  text: string;
  /** The final message was delivered: the deltas are replaced and a snapshot would only repeat them. */
  delivered: boolean;
}

/** Turns whose owner message is remembered for the default quote of a reply (a bounded memory, oldest out first). */
const TURN_MESSAGE_MEMORY = 500;

export class WebChannelAdapter implements ChannelAdapter {
  readonly id = "web" as const;
  readonly capabilities = WEB_CAPABILITIES;
  private readonly messages: ChannelStores["channelMessages"];
  private readonly conversations: ChannelStores["conversations"];
  private readonly files: ChannelStores["channelFiles"] | undefined;
  private readonly journal: ChatJournal;
  private readonly clock: Clock;
  private readonly logger: WebChannelLogger;
  private readonly isTurnTainted: (turnId: string) => boolean | null;
  private running: RunningTurn | null = null;
  private pending: { offset: number; text: string } | null = null;
  private cancelFlush: (() => void) | null = null;
  private readonly seenTurns = new Set<string>();
  /** The message that holds the card of an approval or a gate, by `approval:<id>` or `gate:<id>`. */
  private readonly cardMessages = new Map<string, string>();
  /** The owner's message each turn answers, and whether its replies quote it (decided at the first text of the turn). */
  private readonly turnMessages = new Map<string, { messageId: string; quote: boolean | null }>();
  /** The attention the assistant declared for a turn (`wa_chat_flag_attention`): its answers and files carry it. */
  private readonly turnAttention = new Map<string, Attention>();
  private rotatedEvents = 0;

  constructor(deps: WebChannelAdapterDeps) {
    this.messages = deps.stores.channelMessages;
    this.conversations = deps.stores.conversations;
    this.files = deps.stores.channelFiles;
    this.journal = deps.journal;
    this.clock = deps.clock;
    this.logger = deps.logger ?? noopWebChannelLogger;
    this.isTurnTainted = deps.isTurnTainted ?? (() => null);
    this.journal.setSnapshotSource(() => this.snapshot());
  }

  // ---- delivery ----------------------------------------------------------------------------------

  async deliver(item: OutboundItem): Promise<DeliveryReceipt> {
    switch (item.kind) {
      case "text": {
        // The line that echoes a voice note is WhatsApp's way to show what was heard; the chat shows the transcript
        // under the audio (a later phase), so nothing is stored for it here.
        if (item.purpose === "transcript_echo") return this.receipt(null, 0);
        const replyTo = item.replyTo ? this.replyTo(item.replyTo) : this.defaultReplyTo(item.turnId);
        const message = this.storeAssistantMessage({
          text: item.text,
          replyTo,
          cards: [],
          turnId: item.turnId,
        });
        this.afterFinalMessage(item.turnId);
        return this.receipt(message.id, 1);
      }
      case "card": {
        const message = this.ensureCardMessage(item.card, item.turnId);
        return this.receipt(message.id, 1);
      }
      case "notice":
        this.publishNotice(item.code, item.text);
        return this.receipt(null, 1);
      case "file": {
        // A file for the chat is already in the file store (the service registers it by hash first); the card is its record.
        if (item.source.type !== "stored") {
          throw new WaError(
            "UNSUPPORTED",
            "The web channel delivers files that are already in the file store.",
          );
        }
        const message = this.deliverFile(item.source.file, item.caption, item.turnId ?? null);
        return this.receipt(message.id, 1);
      }
      case "voice":
        // A voice reply is a stored audio file: the service registers it and calls `deliverFile`.
        throw new WaError("UNSUPPORTED", "The web channel delivers a voice reply as a stored audio file.");
    }
  }

  /**
   * A file the assistant delivers: a message with a `file` card (and the caption as its text) in the turn that sent it,
   * announced to the clients as `assistant.message` and `file.ready`. The file's index row learns the message it belongs to.
   */
  deliverFile(file: FileRef, caption: string | null, turnId: string | null): ChatMessage {
    const message = this.storeAssistantMessage({
      text: caption ?? "",
      replyTo: null,
      cards: [{ kind: ChatCardKind.File, file }],
      turnId,
    });
    this.files?.attachToMessage(file.id, message.id);
    this.journal.publish({ type: "file.ready", messageId: message.id, file });
    return message;
  }

  /** A report the assistant published as a view in this turn: a message with the card that opens it. */
  deliverView(view: { viewId: string; title: string }, turnId: string | null): ChatMessage {
    return this.storeAssistantMessage({
      text: "",
      replyTo: null,
      cards: [{ kind: ChatCardKind.View, viewId: view.viewId, title: view.title }],
      turnId,
    });
  }

  setActivity(): void {
    // The chat shows activity through the turn events (queued, started, finished), not a presence signal.
  }

  async quoteOf(ref: MessageRef): Promise<QuotedText | null> {
    if (ref.conversationId !== WEB_CONVERSATION_ID) return null;
    const message = this.messages.get(WEB_CONVERSATION_ID, ref.messageId);
    if (message === null) return null;
    return {
      messageId: message.id,
      role: message.role,
      text: message.text,
      // An owner message is the owner's own words. An assistant message carries the trust mark of the turn that wrote it.
      tainted: message.role === ChatRole.Assistant ? this.taintOf(message) : false,
      files: message.attachments.map((file) => ({ id: file.id, name: file.name })),
    };
  }

  // ---- turn events -------------------------------------------------------------------------------

  /** Called by the core as a turn of the web conversation moves. Never throws and never blocks. */
  onTurnEvent(event: TurnEvent): void {
    try {
      this.handle(event);
    } catch (error) {
      this.logger.warn(
        { kind: event.kind, err: error instanceof Error ? error.message : String(error) },
        "web channel could not publish a turn event",
      );
    }
  }

  /**
   * The request was queued behind other turns. The pipeline's own `queued` event and the answer to the request both end
   * here; only the first one counts, and nothing is published for a turn that already started.
   */
  noteQueued(turnId: string, position: number): void {
    this.handle({ kind: "queued", turnId, position });
  }

  /** A quiet line for the owner (a refused request, a usage wait); the chat shows it in the status or as a toast. */
  publishNotice(code: string, text: string): void {
    this.flush();
    this.journal.publish({ type: "notice", code, text });
  }

  /** How many `context.rotated` events this adapter has published (the service checks whether `/new` already did). */
  get rotations(): number {
    return this.rotatedEvents;
  }

  /**
   * The session was replaced. The line the owner sees at this point is stored as a quiet system message (so a reload
   * shows it where it happened) and told live by `context.rotated`; both carry data only, the screen words the line.
   * `summaryAt` is the time of the summary written at this rotation, or `null` when none was. A summary written now
   * is also announced by `summary.updated`, ahead of the rotation, so a screen that reads the summary on the
   * rotation already finds the new one.
   */
  publishRotated(summaryAt: number | null): void {
    this.flush();
    this.conversations.ensure(WEB_CONVERSATION_ID);
    this.messages.insert(WEB_CONVERSATION_ID, {
      role: ChatRole.System,
      text: "",
      replyTo: null,
      subjectId: null,
      clientId: null,
      turnId: null,
      cards: [
        {
          kind: ChatCardKind.Notice,
          code: summaryAt === null ? ChatNoticeCode.ContextRotated : ChatNoticeCode.ContextSummarized,
          text: "",
        },
      ],
      attachments: [],
      pendingRefs: [],
      at: this.clock.now(),
    });
    if (summaryAt !== null) this.journal.publish({ type: "summary.updated" });
    this.journal.publish({ type: "context.rotated", summaryAt });
    this.rotatedEvents++;
  }

  /** The owner saved or deleted the summary: the screens read it again. */
  publishSummaryUpdated(): void {
    this.flush();
    this.journal.publish({ type: "summary.updated" });
  }

  private handle(event: TurnEvent): void {
    switch (event.kind) {
      case "queued": {
        if (event.position < 1 || this.seenTurns.has(event.turnId)) return;
        this.markSeen(event.turnId);
        this.journal.publish({ type: "turn.queued", turnId: event.turnId, position: event.position });
        return;
      }
      case "started": {
        this.flush();
        this.markSeen(event.turnId);
        this.running = { turnId: event.turnId, text: "", delivered: false };
        this.journal.publish({ type: "turn.started", turnId: event.turnId });
        return;
      }
      case "delta":
        this.onDelta(event.turnId, event.offset, event.text);
        return;
      case "tool": {
        this.flush();
        if (event.phase === "started") {
          this.journal.publish({
            type: "tool.started",
            turnId: event.turnId,
            toolCallId: event.toolCallId,
            tool: event.tool,
            label: event.label ?? event.tool,
          });
        } else {
          this.journal.publish({
            type: "tool.finished",
            turnId: event.turnId,
            toolCallId: event.toolCallId,
            ok: event.ok ?? false,
            durationMs: event.durationMs ?? 0,
          });
        }
        return;
      }
      case "approval":
        this.onApproval(event);
        return;
      case "gate":
        this.onGate(event);
        return;
      case "file":
        this.flush();
        this.journal.publish({ type: "file.ready", messageId: event.messageId, file: event.file });
        return;
      case "notice":
        this.publishNotice(event.code, event.text);
        return;
      case "transcript":
        this.onTranscript(event.messageId, event.text);
        return;
      case "finished":
        this.flush();
        this.closeTurn(event.turnId);
        this.journal.publish({ type: "turn.finished", turnId: event.turnId, durationMs: event.durationMs });
        return;
      case "failed":
        this.flush();
        this.closeTurn(event.turnId);
        this.journal.publish({ type: "turn.failed", turnId: event.turnId, reason: event.reason });
        return;
      case "rotated":
        this.publishRotated(event.summaryAt);
        return;
    }
  }

  /**
   * What was heard in the owner's audio becomes the text of the message (after the caption, when there is one): the
   * history, the search and the quote read it from there. The clients get it as `message.updated`.
   */
  private onTranscript(messageId: string, transcript: string): void {
    const message = this.messages.get(WEB_CONVERSATION_ID, messageId);
    if (message === null || message.role !== ChatRole.Owner) return;
    const text = message.text.trim() === "" ? transcript : `${message.text}\n\n${transcript}`;
    this.messages.update(WEB_CONVERSATION_ID, messageId, { text });
    this.journal.publish({ type: "message.updated", messageId, fields: { transcript, text } });
  }

  // ---- text deltas -------------------------------------------------------------------------------

  /**
   * Adds text to the running turn and batches it. The clients rebuild the text as `text.slice(0, offset) + delta`, so an
   * offset inside what is already written replaces the tail (a message of the turn that restarted); an offset past the end
   * means text was lost upstream, and the delta is published at the real end so the clients stay consistent.
   */
  private onDelta(turnId: string, offset: number, text: string): void {
    if (text === "") return;
    if (this.running?.turnId !== turnId) {
      // A delta for a turn whose start was not seen (the stream resumed, or the pipeline skipped it): follow it anyway.
      this.flush();
      this.running = { turnId, text: "", delivered: false };
    }
    const running = this.running;
    if (running === null) return;
    if (running.delivered) {
      // The previous message of this turn was delivered; this is the start of the next one.
      running.delivered = false;
      running.text = "";
    }
    if (offset < running.text.length) {
      this.flush();
      running.text = running.text.slice(0, offset);
    }
    this.pending ??= { offset: running.text.length, text: "" };
    this.pending.text += text;
    running.text += text;
    this.cancelFlush ??= this.clock.setTimer(() => this.flush(), CHAT_STREAM.deltaBatchMs);
  }

  /** Publishes the batched text now (before any event that must come after it). */
  private flush(): void {
    this.cancelFlush?.();
    this.cancelFlush = null;
    const pending = this.pending;
    this.pending = null;
    if (pending === null || this.running === null) return;
    this.journal.publishDelta(this.running.turnId, pending.offset, pending.text);
  }

  private snapshot(): RunningTurnSnapshot | null {
    // What waits in the batch goes out first, to the clients already following; the new one then starts from the whole text.
    this.flush();
    if (this.running === null || this.running.delivered) return null;
    return { turnId: this.running.turnId, text: this.running.text };
  }

  private closeTurn(turnId: string): void {
    if (this.running?.turnId === turnId) this.running = null;
    this.markSeen(turnId);
  }

  private afterFinalMessage(turnId: string | null): void {
    if (this.running === null || (turnId !== null && this.running.turnId !== turnId)) return;
    this.running.delivered = true;
  }

  private markSeen(turnId: string): void {
    this.seenTurns.add(turnId);
    if (this.seenTurns.size > SEEN_TURNS_LIMIT) {
      const oldest = this.seenTurns.values().next().value;
      if (oldest !== undefined) this.seenTurns.delete(oldest);
    }
  }

  // ---- approvals and gates -----------------------------------------------------------------------

  private onApproval(event: Extract<TurnEvent, { kind: "approval" }>): void {
    this.flush();
    this.markSeen(event.turnId);
    if (event.phase === "requested") {
      const message = this.ensureCardMessage(
        {
          kind: ChatCardKind.Approval,
          approvalId: event.approvalId,
          summary: event.summary,
          destination: event.destination,
          expiresAt: event.expiresAt,
          state: "pending",
          via: null,
          ...(event.thirdPartyContext ? { thirdPartyContext: true } : {}),
          ...(event.delegatedSession ? { delegatedSession: true } : {}),
          ...(event.strictRoute ? { strictRoute: true } : {}),
        },
        event.turnId,
      );
      this.journal.publish({
        type: "approval.requested",
        approvalId: event.approvalId,
        summary: event.summary,
        destination: event.destination,
        expiresAt: event.expiresAt,
        messageId: message.id,
        ...(event.thirdPartyContext ? { thirdPartyContext: true } : {}),
        ...(event.delegatedSession ? { delegatedSession: true } : {}),
        ...(event.strictRoute ? { strictRoute: true } : {}),
      });
      return;
    }
    if (event.state === "pending") return;
    this.updateCard(`approval:${event.approvalId}`, (card) =>
      card.kind === ChatCardKind.Approval && card.approvalId === event.approvalId
        ? { ...card, state: event.state, via: event.via }
        : card,
    );
    this.journal.publish({
      type: "approval.resolved",
      approvalId: event.approvalId,
      decision: event.state,
      via: event.via,
    });
  }

  private onGate(event: Extract<TurnEvent, { kind: "gate" }>): void {
    this.flush();
    this.markSeen(event.turnId);
    if (event.phase === "requested") {
      this.ensureCardMessage(
        {
          kind: ChatCardKind.Gate,
          gateId: event.gateId,
          reason: event.reason,
          attemptsLeft: event.attemptsLeft,
          expiresAt: event.expiresAt,
          state: "pending",
        },
        event.turnId,
      );
      this.journal.publish({
        type: "gate.requested",
        gateId: event.gateId,
        reason: event.reason,
        attemptsLeft: event.attemptsLeft,
        expiresAt: event.expiresAt,
      });
      return;
    }
    if (event.state === "pending") return;
    this.updateCard(`gate:${event.gateId}`, (card) =>
      card.kind === ChatCardKind.Gate && card.gateId === event.gateId
        ? { ...card, state: event.state }
        : card,
    );
    this.journal.publish({ type: "gate.resolved", gateId: event.gateId, result: event.state });
  }

  /**
   * The message that holds a card. An approval or a gate has one message however many times it is announced (the core
   * may deliver the card and also emit the turn event); anything else is a new message.
   */
  private ensureCardMessage(card: ChatCard, turnId: string | null): ChatMessage {
    const key = cardKey(card);
    if (key !== null) {
      const known = this.cardMessages.get(key);
      const existing = known === undefined ? null : this.messages.get(WEB_CONVERSATION_ID, known);
      if (existing !== null) return existing;
    }
    const message = this.storeAssistantMessage({ text: "", replyTo: null, cards: [card], turnId });
    if (key !== null) this.cardMessages.set(key, message.id);
    return message;
  }

  private updateCard(key: string, change: (card: ChatCard) => ChatCard): void {
    const messageId = this.cardMessages.get(key);
    if (messageId === undefined) return;
    const message = this.messages.get(WEB_CONVERSATION_ID, messageId);
    if (message === null) return;
    const cards = message.cards.map(change);
    this.messages.update(WEB_CONVERSATION_ID, messageId, { cards });
    this.journal.publish({ type: "message.updated", messageId, fields: { cards } });
  }

  // ---- attention ---------------------------------------------------------------------------------

  /**
   * The assistant declared, through its own tool, that this turn's answer needs the owner's special attention. The
   * answers and files the turn delivers from now on carry the reason; what the turn already delivered stays as it was.
   * A later call of the same turn replaces the reason. Nothing here reads a word of any message.
   */
  flagAttention(turnId: string, reason: string): void {
    this.turnAttention.set(turnId, { reason });
    if (this.turnAttention.size > TURN_MESSAGE_MEMORY) {
      const oldest = this.turnAttention.keys().next().value;
      if (oldest !== undefined) this.turnAttention.delete(oldest);
    }
  }

  // ---- storage -----------------------------------------------------------------------------------

  private storeAssistantMessage(input: {
    text: string;
    replyTo: ChatMessage["replyTo"];
    cards: ChatCard[];
    turnId: string | null;
  }): ChatMessage {
    this.flush();
    this.conversations.ensure(WEB_CONVERSATION_ID);
    // A request for a yes or a code always notifies by its own card: attention is only for answers and files.
    const asksForAnswer = input.cards.some(
      (card) => card.kind === ChatCardKind.Approval || card.kind === ChatCardKind.Gate,
    );
    const attention =
      input.turnId === null || asksForAnswer ? undefined : this.turnAttention.get(input.turnId);
    const { message } = this.messages.insert(WEB_CONVERSATION_ID, {
      role: ChatRole.Assistant,
      text: input.text,
      replyTo: input.replyTo,
      subjectId: null,
      clientId: null,
      turnId: input.turnId,
      cards: input.cards,
      attachments: [],
      pendingRefs: [],
      ...(attention === undefined ? {} : { attention }),
      at: this.clock.now(),
    });
    this.journal.publish({
      type: "assistant.message",
      // A message that belongs to no turn (a notice from the daemon) is its own turn for the screen.
      turnId: input.turnId ?? message.id,
      message,
    });
    return message;
  }

  /**
   * The owner's message a turn answers, so `defaultReplyTo` can point at it. `service.send` registers it when the turn
   * is accepted; the first registration of a turn wins (a turn that batches several requests answers the first).
   */
  noteTurnMessage(turnId: string, messageId: string): void {
    if (this.turnMessages.has(turnId)) return;
    this.turnMessages.set(turnId, { messageId, quote: null });
    if (this.turnMessages.size > TURN_MESSAGE_MEMORY) {
      const oldest = this.turnMessages.keys().next().value;
      if (oldest !== undefined) this.turnMessages.delete(oldest);
    }
  }

  /**
   * A reply quotes the owner's message it answers when the conversation moved on while the assistant worked (another
   * message came after it, from the owner or from the assistant), so the owner can tell which of his messages is being
   * answered. When the owner's message is still the last one the reply sits right under it and needs no quote. The
   * choice is made once per turn, at its first text, and kept for the rest of the turn.
   */
  private defaultReplyTo(turnId: string | null): ChatMessage["replyTo"] {
    const turn = turnId === null ? undefined : this.turnMessages.get(turnId);
    if (turn === undefined) return null;
    if (turn.quote === null) {
      // What this turn itself wrote (a card, an earlier part) does not count as the conversation moving on.
      const before = this.messages
        .page(WEB_CONVERSATION_ID, { limit: 20 })
        .messages.filter((message) => message.turnId !== turnId)
        .at(-1);
      turn.quote = before !== undefined && before.id !== turn.messageId;
    }
    return turn.quote
      ? this.replyTo({ conversationId: WEB_CONVERSATION_ID, messageId: turn.messageId })
      : null;
  }

  private replyTo(ref: MessageRef): ChatMessage["replyTo"] {
    if (ref.conversationId !== WEB_CONVERSATION_ID) return null;
    const quoted = this.messages.get(WEB_CONVERSATION_ID, ref.messageId);
    return quoted === null
      ? null
      : { id: quoted.id, excerpt: excerptOf(quoted, CHAT_LIMITS.replyExcerptMax) };
  }

  private taintOf(message: ChatMessage): boolean {
    if (message.turnId === null) return true;
    return this.isTurnTainted(message.turnId) !== false;
  }

  private receipt(messageId: string | null, parts: number): DeliveryReceipt {
    return { messageId, parts, deliveredAt: this.clock.now() };
  }
}

function cardKey(card: ChatCard): string | null {
  if (card.kind === ChatCardKind.Approval) return `approval:${card.approvalId}`;
  if (card.kind === ChatCardKind.Gate) return `gate:${card.gateId}`;
  return null;
}
