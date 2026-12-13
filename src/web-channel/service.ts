/**
 * The rules of the web channel (spec 1.3 to 1.6). Every call checks first that the channel is on (`channel_disabled`
 * otherwise, and nothing is written, so no `web` conversation row appears), then does one thing: store the owner's
 * message and hand it to the pipeline, read the history, report the state, forward a decision. The words the owner reads
 * (the notice of a refused request) come from the catalog; nothing here reads the words of a message.
 */
import {
  CHAT_LIMITS,
  CHAT_STREAM,
  type ChatApprovalDecideInput,
  type ChatApprovalDecideOutput,
  type ChatCancelOutput,
  type ChatCommandsOutput,
  type ChatGateSubmitInput,
  type ChatGateSubmitOutput,
  type ChatHistoryInput,
  type ChatHistoryOutput,
  type ChatMessage,
  type ChatNewConversationOutput,
  type ChatPin,
  type ChatPresenceInput,
  ChatReason,
  type ChatSearchInput,
  type ChatSearchOutput,
  type ChatSendInput,
  type ChatSendOutput,
  type ChatSendPendingRef,
  type ChatStateOutput,
  type FileRef,
  WEB_CONVERSATION_ID,
} from "@wa-agent/contracts";
import type { Clock, ModuleStream } from "../core/agent-ports.js";
import type { ChatRefusalReason, ChatTurnPort } from "../core/channel-ports.js";
import type { ChannelStores } from "../core/channel-store.js";
import { t } from "../i18n/index.js";
import type { WebChannelAdapter } from "./adapter.js";
import type { ChatJournal } from "./journal.js";
import { excerptOf } from "./text.js";
import { chatRefusal, noopWebChannelLogger, type WebChannelConfig, type WebChannelLogger } from "./types.js";

export interface WebChannelServiceDeps {
  stores: ChannelStores;
  turns: ChatTurnPort;
  adapter: WebChannelAdapter;
  journal: ChatJournal;
  /** Read at every call: turning the channel on or off at reload takes effect without rebuilding the service. */
  config: () => WebChannelConfig;
  clock: Clock;
  logger?: WebChannelLogger;
}

/** What the owner is told when the pipeline does not take a request. The code is the reason, the text is the catalog's. */
function refusalText(reason: ChatRefusalReason): string {
  switch (reason) {
    case "paused":
      return t("webChannel.notice.paused");
    case "disabled":
      return t("webChannel.notice.disabled");
    case "rate_limited":
      return t("webChannel.notice.rateLimited");
    case "usage_wait":
      return t("webChannel.notice.usageWait");
    case "too_large":
      return t("webChannel.notice.tooLarge");
    case "empty":
      return t("webChannel.notice.empty");
  }
}

export class WebChannelService {
  private readonly stores: ChannelStores;
  private readonly turns: ChatTurnPort;
  private readonly adapter: WebChannelAdapter;
  private readonly journal: ChatJournal;
  private readonly config: () => WebChannelConfig;
  private readonly clock: Clock;
  private readonly logger: WebChannelLogger;

  constructor(deps: WebChannelServiceDeps) {
    this.stores = deps.stores;
    this.turns = deps.turns;
    this.adapter = deps.adapter;
    this.journal = deps.journal;
    this.config = deps.config;
    this.clock = deps.clock;
    this.logger = deps.logger ?? noopWebChannelLogger;
  }

  /** Every route starts here. With the channel off nothing is read, written or started. */
  assertEnabled(): void {
    if (!this.config().enabled) {
      throw chatRefusal(ChatReason.ChannelDisabled, "The web channel is turned off.");
    }
  }

  // ---- messages ----------------------------------------------------------------------------------

  /**
   * Stores the owner's message and puts the request in the shared queue. The same `clientId` again returns the first
   * message and starts nothing. A request the pipeline does not take stays in the history and the owner gets a notice.
   */
  async send(input: ChatSendInput): Promise<ChatSendOutput> {
    this.assertEnabled();
    const existing = this.stores.channelMessages.findByClientId(WEB_CONVERSATION_ID, input.clientId);
    if (existing) return { message: existing, duplicate: true };

    const attachments = this.resolveAttachments(input.attachmentIds ?? []);
    if (input.text.trim() === "" && attachments.length === 0) {
      throw chatRefusal(ChatReason.InvalidInput, "A message needs text or a file.");
    }
    const reply = input.replyToId ? await this.resolveReply(input.replyToId) : null;

    this.stores.conversations.ensure(WEB_CONVERSATION_ID);
    const inserted = this.stores.channelMessages.insert(WEB_CONVERSATION_ID, {
      role: "owner",
      text: input.text,
      replyTo: reply?.replyTo ?? null,
      subjectId: input.subjectId ?? null,
      clientId: input.clientId,
      turnId: null,
      cards: [],
      attachments,
      // The message keeps the plain reference; the dossier of the panel goes to the turn only.
      pendingRefs: (input.pendingRefs ?? []).map(({ dossier: _dossier, ...plain }) => plain),
      at: this.clock.now(),
    });
    if (inserted.duplicate) return { message: inserted.message, duplicate: true };
    const message = inserted.message;
    for (const file of attachments) this.stores.channelFiles.attachToMessage(file.id, message.id);

    this.journal.publish({ type: "message.accepted", message, clientId: input.clientId });
    this.startTurn(message, reply?.quoted ?? null, attachments, input.pendingRefs ?? []);
    return { message, duplicate: false };
  }

  private startTurn(
    message: ChatMessage,
    quoted: Awaited<ReturnType<WebChannelAdapter["quoteOf"]>>,
    attachments: readonly FileRef[],
    pendingRefs: readonly ChatSendPendingRef[],
  ): void {
    try {
      const result = this.turns.submit({
        messageId: message.id,
        clientId: message.clientId ?? "",
        text: message.text,
        subjectId: message.subjectId,
        quoted,
        attachments,
        pendingRefs,
        receivedAt: message.at,
      });
      if (!result.accepted) {
        this.adapter.publishNotice(result.reason, refusalText(result.reason));
      } else if (result.queuePosition >= 1) {
        this.adapter.noteQueued(result.turnId, result.queuePosition);
      }
    } catch (error) {
      // The message is stored and shown; the owner is told it did not start and can send it again as a new message.
      this.logger.error(
        { err: error instanceof Error ? error.message : String(error) },
        "the pipeline could not take a web request",
      );
      this.adapter.publishNotice("error", t("webChannel.notice.failed"));
    }
  }

  /** The quote of a message of this conversation. Another conversation is refused; a message that does not exist is not found. */
  private async resolveReply(id: string): Promise<{
    replyTo: NonNullable<ChatMessage["replyTo"]>;
    quoted: Awaited<ReturnType<WebChannelAdapter["quoteOf"]>>;
  }> {
    const found = this.stores.channelMessages.get(WEB_CONVERSATION_ID, id);
    if (found === null) {
      if (this.stores.channelMessages.get("whatsapp", id) !== null) {
        throw chatRefusal(
          ChatReason.ReplyOtherConversation,
          "A reply can only quote a message of the same conversation.",
        );
      }
      throw chatRefusal(ChatReason.MessageNotFound, "The quoted message does not exist.");
    }
    return {
      replyTo: { id: found.id, excerpt: excerptOf(found, CHAT_LIMITS.replyExcerptMax) },
      quoted: await this.adapter.quoteOf({ conversationId: WEB_CONVERSATION_ID, messageId: found.id }),
    };
  }

  /** Files the owner attached: they must be in this conversation's index and still on disk. */
  private resolveAttachments(ids: readonly string[]): FileRef[] {
    return [...new Set(ids)].map((id) => {
      const record = this.stores.channelFiles.get(id);
      if (record === null || record.conversationId !== WEB_CONVERSATION_ID || !record.available) {
        throw chatRefusal(ChatReason.NotFound, "An attached file does not exist.");
      }
      return {
        id: record.id,
        hash: record.hash,
        name: record.name,
        mime: record.mime,
        size: record.size,
        kind: record.kind,
        origin: record.origin,
        available: record.available,
      };
    });
  }

  /** A page before a `seq`, the newest page, or the page around a message (`around` wins when both are given). */
  history(input: ChatHistoryInput): ChatHistoryOutput {
    this.assertEnabled();
    const limit = input.limit ?? CHAT_LIMITS.historyLimitDefault;
    const messages = this.stores.channelMessages;
    const newest = messages.page(WEB_CONVERSATION_ID, { limit: 1 }).messages[0]?.seq ?? 0;
    if (input.around !== undefined) {
      const target = messages.get(WEB_CONVERSATION_ID, input.around);
      if (target === null) throw chatRefusal(ChatReason.MessageNotFound, "The message does not exist.");
      // A window that ends half a page after the target, so the target sits in the middle.
      const page = messages.page(WEB_CONVERSATION_ID, {
        beforeSeq: target.seq + Math.floor(limit / 2) + 1,
        limit,
      });
      const last = page.messages.at(-1)?.seq ?? 0;
      return { messages: page.messages, hasMoreBefore: page.hasMore, hasMoreAfter: last < newest };
    }
    const page = messages.page(WEB_CONVERSATION_ID, {
      limit,
      ...(input.before === undefined ? {} : { beforeSeq: input.before }),
    });
    return {
      messages: page.messages,
      hasMoreBefore: page.hasMore,
      hasMoreAfter: input.before !== undefined && newest >= input.before,
    };
  }

  search(input: ChatSearchInput): ChatSearchOutput {
    this.assertEnabled();
    const results = this.stores.channelMessages.search(WEB_CONVERSATION_ID, {
      query: input.q,
      limit: input.limit ?? CHAT_LIMITS.searchLimitDefault,
    });
    return { results };
  }

  // ---- state and control -------------------------------------------------------------------------

  state(): ChatStateOutput {
    this.assertEnabled();
    const pipeline = this.turns.state();
    const summary = this.turns.summary();
    return {
      lastEventId: this.journal.lastId(),
      status: pipeline.status,
      queuePosition:
        pipeline.queuePosition !== null && pipeline.queuePosition >= 1 ? pipeline.queuePosition : null,
      turnId: pipeline.turnId,
      pins: this.pins(),
      pendingApprovals: pipeline.pendingApprovals.map((approval) => ({ ...approval })),
      pendingGate: pipeline.pendingGate ? { ...pipeline.pendingGate } : null,
      contextPercent: pipeline.contextPercent,
      summary: summary ? { at: summary.at, edited: summary.edited } : null,
      resetAt: pipeline.resetAt,
    };
  }

  private pins(): ChatPin[] {
    return this.stores.channelMessages.pinned(WEB_CONVERSATION_ID).flatMap((message) =>
      message.pinnedAt === null
        ? []
        : [
            {
              messageId: message.id,
              seq: message.seq,
              role: message.role,
              excerpt: excerptOf(message, CHAT_LIMITS.excerptMax),
              pinnedAt: message.pinnedAt,
            },
          ],
    );
  }

  commands(): ChatCommandsOutput {
    this.assertEnabled();
    return { commands: [...this.turns.commands()] };
  }

  cancel(): ChatCancelOutput {
    this.assertEnabled();
    return { cancelled: this.turns.cancel().cancelled };
  }

  decideApproval(input: ChatApprovalDecideInput): Promise<ChatApprovalDecideOutput> {
    this.assertEnabled();
    return this.turns.decideApproval({ approvalId: input.approvalId, decision: input.decision });
  }

  /** The code is handed to the gate and forgotten: it is never logged, stored or put in an event. */
  submitGateCode(input: ChatGateSubmitInput): Promise<ChatGateSubmitOutput> {
    this.assertEnabled();
    return this.turns.submitGateCode({ gateId: input.gateId, code: input.code });
  }

  newConversation(): ChatNewConversationOutput {
    this.assertEnabled();
    this.stores.conversations.ensure(WEB_CONVERSATION_ID);
    const before = this.adapter.rotations;
    const { rotatedAt } = this.turns.newConversation();
    // The pipeline announces the rotation through the adapter; when it did not, the other tabs still need to know.
    if (this.adapter.rotations === before) this.adapter.publishRotated(this.turns.summary()?.at ?? null);
    return { rotatedAt };
  }

  presence(input: ChatPresenceInput): Record<string, never> {
    this.assertEnabled();
    this.turns.setPresence(input.openTabs, this.clock.now());
    return {};
  }

  // ---- the event stream --------------------------------------------------------------------------

  /**
   * `GET /stream/chat-events?after=<id>`: the events after `after`, one snapshot when a turn is running, then the live
   * ones, one JSON object per line, with a ping every 15 seconds. `after` absent means start from now. It ends when the
   * client closes (the signal aborts) or when the client falls behind (the sink refuses a write).
   */
  openEventStream(after: number | null): ModuleStream {
    this.assertEnabled();
    return {
      contentType: "application/x-ndjson",
      run: (sink, signal) =>
        new Promise<void>((resolve) => {
          let stopped = false;
          let unsubscribe: (() => void) | null = null;
          let cancelPing: (() => void) | null = null;
          const stop = (): void => {
            if (stopped) return;
            stopped = true;
            unsubscribe?.();
            cancelPing?.();
            resolve();
          };
          const write = (line: unknown): void => {
            if (stopped) return;
            if (!sink.write(`${JSON.stringify(line)}\n`)) stop();
          };
          const armPing = (): void => {
            cancelPing = this.clock.setTimer(() => {
              write({ type: "ping" });
              if (!stopped) armPing();
            }, CHAT_STREAM.daemonPingMs);
          };
          if (signal.aborted) {
            stop();
            return;
          }
          signal.addEventListener("abort", stop, { once: true });
          unsubscribe = this.journal.subscribe(after, write);
          // The client may have gone while the replay was being written.
          if (stopped) unsubscribe();
          else armPing();
        }),
    };
  }
}
