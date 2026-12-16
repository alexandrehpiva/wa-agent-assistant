/**
 * The rules of the web channel (spec 1.3 to 1.6). Every call checks first that the channel is on (`channel_disabled`
 * otherwise, and nothing is written, so no `web` conversation row appears), then does one thing: store the owner's
 * message and hand it to the pipeline, read the history, report the state, forward a decision. The words the owner reads
 * (the notice of a refused request) come from the catalog; nothing here reads the words of a message.
 */
import { lstat, realpath } from "node:fs/promises";
import { basename, isAbsolute, relative, sep } from "node:path";
import {
  CHAT_LIMITS,
  CHAT_STREAM,
  type ChatApprovalDecideInput,
  type ChatApprovalDecideOutput,
  type ChatCancelOutput,
  type ChatCommandsOutput,
  type ChatFileCleanupInput,
  type ChatFileCleanupOutput,
  type ChatFileLinkInput,
  type ChatFileLinkOutput,
  type ChatFileListInput,
  type ChatFileListOutput,
  type ChatFlaggedInput,
  type ChatFlaggedOutput,
  type ChatFlagInput,
  type ChatFlagOutput,
  type ChatGateSubmitInput,
  type ChatGateSubmitOutput,
  type ChatHistoryInput,
  type ChatHistoryOutput,
  type ChatMessage,
  type ChatNewConversationOutput,
  type ChatPin,
  type ChatPinInput,
  type ChatPinOutput,
  type ChatPresenceInput,
  ChatReason,
  type ChatReplyTo,
  type ChatSearchInput,
  type ChatSearchOutput,
  type ChatSendInput,
  type ChatSendOutput,
  type ChatSendPendingRef,
  type ChatStateOutput,
  type ChatSummaryOutput,
  type ChatSummarySetInput,
  chatFileGetQuerySchema,
  chatFilePutOutputSchema,
  chatFilePutQuerySchema,
  type FileRef,
  type QuotedText,
  WEB_CONVERSATION_ID,
  WHATSAPP_FILE_ID_PREFIX,
} from "@wa-agent/contracts";
import type { Clock, ModuleBlobRequest, ModuleBlobResponse, ModuleStream } from "../core/agent-ports.js";
import type {
  ChatRefusalReason,
  ChatTurnPort,
  OwnerRequestLookup,
  OwnerRequestTurnRef,
} from "../core/channel-ports.js";
import type { ChannelStores } from "../core/channel-store.js";
import type { FileStore } from "../core/file-store.js";
import { WaError } from "../core/types.js";
import { t } from "../i18n/index.js";
import type { WebChannelAdapter } from "./adapter.js";
import type { FileLinks } from "./file-links.js";
import { fileLimitsOf, fileRefOf } from "./files.js";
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
  /** The chat's file store and the signer of its download links. */
  files: FileStore;
  links: FileLinks;
  /** The only folder the assistant may deliver files from (`wa_chat_send_file`). */
  outboxDir: string;
  /** The daemon's hub of owner requests: a message that adjusts one names it by key and the hub must know it. */
  ownerRequests?: OwnerRequestLookup;
}

/** How far to trust a message of the chat: the owner's own words, a clean assistant message, or data of unknown origin. */
export type WebMessageTrust = "owner" | "clean" | "tainted";

function trustOf(quoted: Pick<QuotedText, "role" | "tainted">): WebMessageTrust {
  if (quoted.role === "owner") return "owner";
  return quoted.tainted ? "tainted" : "clean";
}

/** What `wa_chat_get_message` returns. */
export interface WebMessageRead {
  messageId: string;
  author: ChatMessage["role"];
  at: number;
  trust: WebMessageTrust;
  trustNote: string;
  totalChars: number;
  offset: number;
  returnedChars: number;
  nextOffset: number | null;
  text: string;
  files: { id: string; name: string }[];
  quotes: string[];
}

/** One reference of `wa_chat_quote_chain`: no text, only what is needed to decide whether to read it. */
export interface WebQuoteChainItem {
  messageId: string;
  author: ChatMessage["role"];
  at: number;
  trust: WebMessageTrust;
  chars: number;
  files: number;
  depth: number;
  citedBy: string[];
}

export interface WebQuoteChain {
  rootId: string;
  items: WebQuoteChainItem[];
  more: boolean;
}

/**
 * The ids a send quotes, in the order the owner chose: `replyToIds`, then the older single `replyToId` when it is not
 * already in the list (an id that appears twice counts once). More than `CHAT_LIMITS.quotesMax` is refused.
 */
export function quoteIdsOf(input: Pick<ChatSendInput, "replyToId" | "replyToIds">): string[] {
  const ids = [...new Set([...(input.replyToIds ?? []), ...(input.replyToId ? [input.replyToId] : [])])];
  if (ids.length > CHAT_LIMITS.quotesMax) {
    throw chatRefusal(
      ChatReason.InvalidInput,
      `A message can quote at most ${CHAT_LIMITS.quotesMax} messages.`,
    );
  }
  return ids;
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
  private readonly files: FileStore;
  private readonly links: FileLinks;
  private readonly outboxDir: string;
  private readonly ownerRequests: OwnerRequestLookup | null;

  constructor(deps: WebChannelServiceDeps) {
    this.ownerRequests = deps.ownerRequests ?? null;
    this.files = deps.files;
    this.links = deps.links;
    this.outboxDir = deps.outboxDir;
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
    const replies = await this.resolveReplies(quoteIdsOf(input));
    const ownerRequest = this.resolveOwnerRequest(input.ownerRequestKey);

    this.stores.conversations.ensure(WEB_CONVERSATION_ID);
    const inserted = this.stores.channelMessages.insert(WEB_CONVERSATION_ID, {
      role: "owner",
      text: input.text,
      replyTo: replies.replyTos[0] ?? null,
      replyTos: replies.replyTos,
      subjectId: input.subjectId ?? null,
      clientId: input.clientId,
      turnId: null,
      cards: [],
      attachments,
      // The message keeps the plain reference; the dossier of the panel goes to the turn only.
      pendingRefs: (input.pendingRefs ?? []).map(({ dossier: _dossier, ...plain }) => plain),
      ...(ownerRequest ? { ownerRequest: { key: ownerRequest.key, title: ownerRequest.detail.title } } : {}),
      at: this.clock.now(),
    });
    if (inserted.duplicate) return { message: inserted.message, duplicate: true };
    const message = inserted.message;
    for (const file of attachments) this.stores.channelFiles.attachToMessage(file.id, message.id);

    this.journal.publish({ type: "message.accepted", message, clientId: input.clientId });
    this.startTurn(message, replies.quotes, attachments, input.pendingRefs ?? [], ownerRequest);
    return { message, duplicate: false };
  }

  private startTurn(
    message: ChatMessage,
    quotes: readonly QuotedText[],
    attachments: readonly FileRef[],
    pendingRefs: readonly ChatSendPendingRef[],
    ownerRequest: OwnerRequestTurnRef | null,
  ): void {
    try {
      const result = this.turns.submit({
        messageId: message.id,
        clientId: message.clientId ?? "",
        text: message.text,
        subjectId: message.subjectId,
        quotes,
        attachments,
        pendingRefs,
        ...(ownerRequest ? { ownerRequest } : {}),
        receivedAt: message.at,
      });
      if (!result.accepted) {
        this.adapter.publishNotice(result.reason, refusalText(result.reason));
      } else {
        this.adapter.noteTurnMessage(result.turnId, message.id);
        if (result.queuePosition >= 1) this.adapter.noteQueued(result.turnId, result.queuePosition);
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

  /**
   * The request of the daemon the owner is adjusting: the key must be one the daemon's hub knows (open, or ended a moment
   * ago); anything else is refused as not found and nothing is stored. The detail is the hub's record, never the panel's.
   */
  private resolveOwnerRequest(key: string | undefined): OwnerRequestTurnRef | null {
    if (key === undefined) return null;
    const detail = this.ownerRequests?.detail(key) ?? null;
    if (detail === null) {
      throw chatRefusal(ChatReason.NotFound, "That request of the daemon is not known.");
    }
    if (!detail.actions.adjust) {
      throw chatRefusal(
        ChatReason.NotDecidable,
        "That request of the daemon cannot be adjusted with the assistant.",
      );
    }
    return { key, detail };
  }

  /**
   * The quotes of the message, in the order given. Another conversation is refused; a message that does not exist is
   * not found. A quoted message that cannot be read for the prompt is left out of `quotes` but still shown in the chat.
   */
  private async resolveReplies(ids: readonly string[]): Promise<{
    replyTos: ChatReplyTo[];
    quotes: QuotedText[];
  }> {
    const replyTos: ChatReplyTo[] = [];
    const quotes: QuotedText[] = [];
    for (const id of ids) {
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
      replyTos.push({ id: found.id, excerpt: excerptOf(found, CHAT_LIMITS.replyExcerptMax) });
      const quoted = await this.adapter.quoteOf({ conversationId: WEB_CONVERSATION_ID, messageId: found.id });
      if (quoted !== null) quotes.push(quoted);
    }
    quotes.push(...(await this.cascadeOf(quotes)));
    return { replyTos, quotes };
  }

  /**
   * The messages that the quoted ones quote in turn, breadth first: link 2 is what the owner's messages quote, link 3
   * what those quote, no further (`CHAT_LIMITS.quoteDepthMax`), at most `CHAT_LIMITS.quoteCascadeMax` messages in all. A
   * message already in the prompt is never added again: it only gains the extra message that cites it (`citedBy`). One
   * that cannot be read is skipped.
   */
  private async cascadeOf(chosen: readonly QuotedText[]): Promise<QuotedText[]> {
    const seen = new Map<string, QuotedText>(chosen.map((quote) => [quote.messageId, quote]));
    const added: QuotedText[] = [];
    let level: readonly QuotedText[] = chosen;
    for (let depth = 2; depth <= CHAT_LIMITS.quoteDepthMax && level.length > 0; depth += 1) {
      const next: QuotedText[] = [];
      for (const parent of level) {
        const message = this.stores.channelMessages.get(WEB_CONVERSATION_ID, parent.messageId);
        for (const cited of message?.replyTos ?? []) {
          const known = seen.get(cited.id);
          if (known !== undefined) {
            if (known.depth !== undefined && !known.citedBy?.includes(parent.messageId)) {
              known.citedBy = [...(known.citedBy ?? []), parent.messageId];
            }
            continue;
          }
          if (added.length >= CHAT_LIMITS.quoteCascadeMax) continue;
          const quoted = await this.adapter.quoteOf({
            conversationId: WEB_CONVERSATION_ID,
            messageId: cited.id,
          });
          if (quoted === null) continue;
          const entry: QuotedText = { ...quoted, citedBy: [parent.messageId], depth };
          seen.set(entry.messageId, entry);
          added.push(entry);
          next.push(entry);
        }
      }
      level = next;
    }
    return added;
  }

  /**
   * Files the owner attached: an upload of this conversation that is still on disk, or WhatsApp media pointed at by its
   * `wa:` id (no copy is made; the file store reads it from the media folder).
   */
  private resolveAttachments(ids: readonly string[]): FileRef[] {
    return [...new Set(ids)].map((id) => {
      if (id.startsWith(WHATSAPP_FILE_ID_PREFIX)) {
        const media = this.files.lookup(id);
        if (media === null || !media.available) {
          throw chatRefusal(ChatReason.NotFound, "An attached file does not exist.");
        }
        return media;
      }
      const record = this.stores.channelFiles.get(id);
      if (record === null || record.conversationId !== WEB_CONVERSATION_ID || !record.available) {
        throw chatRefusal(ChatReason.NotFound, "An attached file does not exist.");
      }
      return fileRefOf(record);
    });
  }

  /** A file as it is now: a restore or a cleanup may have taken its bytes since the message was stored. */
  private currentFile(file: FileRef): FileRef {
    return { ...file, available: this.files.lookup(file.id)?.available ?? false };
  }

  private withCurrentFiles(message: ChatMessage): ChatMessage {
    if (message.attachments.length === 0 && message.cards.every((card) => card.kind !== "file"))
      return message;
    return {
      ...message,
      attachments: message.attachments.map((file) => this.currentFile(file)),
      cards: message.cards.map((card) =>
        card.kind === "file" ? { ...card, file: this.currentFile(card.file) } : card,
      ),
    };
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
      return {
        messages: page.messages.map((message) => this.withCurrentFiles(message)),
        hasMoreBefore: page.hasMore,
        hasMoreAfter: last < newest,
      };
    }
    const page = messages.page(WEB_CONVERSATION_ID, {
      limit,
      ...(input.before === undefined ? {} : { beforeSeq: input.before }),
    });
    return {
      messages: page.messages.map((message) => this.withCurrentFiles(message)),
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
    if (this.adapter.rotations === before) this.adapter.publishRotated(null);
    return { rotatedAt };
  }

  // ---- summary --------------------------------------------------------------------------------------

  summaryGet(): ChatSummaryOutput {
    this.assertEnabled();
    return { summary: this.turns.summary() };
  }

  /** The owner's correction: stored as written (the size limit is the setting's), marked as edited, told to the screens. */
  summarySet(input: ChatSummarySetInput): ChatSummaryOutput {
    this.assertEnabled();
    const summary = this.turns.setSummary(input.text);
    this.adapter.publishSummaryUpdated();
    return { summary };
  }

  /** The next rotation then starts without this summary. */
  summaryClear(): ChatSummaryOutput {
    this.assertEnabled();
    this.turns.clearSummary();
    this.adapter.publishSummaryUpdated();
    return { summary: null };
  }

  presence(input: ChatPresenceInput): Record<string, never> {
    this.assertEnabled();
    this.turns.setPresence(input.openTabs, this.clock.now());
    return {};
  }

  // ---- pins ---------------------------------------------------------------------------------------

  /** Pins a message of the conversation (at most three). Pinning a pinned message changes nothing. */
  pin(input: ChatPinInput): ChatPinOutput {
    this.assertEnabled();
    const messages = this.stores.channelMessages;
    const message = messages.get(WEB_CONVERSATION_ID, input.messageId);
    if (message === null) throw chatRefusal(ChatReason.MessageNotFound, "The message does not exist.");
    if (message.pinnedAt !== null) return { pins: this.pins() };
    if (messages.pinned(WEB_CONVERSATION_ID).length >= CHAT_LIMITS.pinsMax) {
      throw chatRefusal(ChatReason.TooManyPins, "Three messages are already pinned.");
    }
    messages.setPinned(WEB_CONVERSATION_ID, message.id, this.clock.now());
    this.journal.publish({ type: "message.pinned", messageId: message.id });
    return { pins: this.pins() };
  }

  unpin(input: ChatPinInput): ChatPinOutput {
    this.assertEnabled();
    const messages = this.stores.channelMessages;
    const message = messages.get(WEB_CONVERSATION_ID, input.messageId);
    if (message === null) throw chatRefusal(ChatReason.MessageNotFound, "The message does not exist.");
    if (message.pinnedAt === null) return { pins: this.pins() };
    messages.setPinned(WEB_CONVERSATION_ID, message.id, null);
    this.journal.publish({ type: "message.unpinned", messageId: message.id });
    return { pins: this.pins() };
  }

  // ---- flags --------------------------------------------------------------------------------------

  /** Puts a flag of the closed list on a message (any role); a flag it already has changes nothing. */
  flag(input: ChatFlagInput): ChatFlagOutput {
    return this.changeFlags(input, true);
  }

  unflag(input: ChatFlagInput): ChatFlagOutput {
    return this.changeFlags(input, false);
  }

  private changeFlags(input: ChatFlagInput, on: boolean): ChatFlagOutput {
    this.assertEnabled();
    const messages = this.stores.channelMessages;
    const message = messages.get(WEB_CONVERSATION_ID, input.messageId);
    if (message === null) throw chatRefusal(ChatReason.MessageNotFound, "The message does not exist.");
    if (message.flags.includes(input.flag) === on) return { messageId: message.id, flags: message.flags };
    const flags = on ? [...message.flags, input.flag] : message.flags.filter((flag) => flag !== input.flag);
    messages.setFlags(WEB_CONVERSATION_ID, message.id, flags);
    // Read back, so the answer and the event carry the stored order (the one of `CHAT_FLAGS`).
    const stored = messages.get(WEB_CONVERSATION_ID, message.id)?.flags ?? [];
    this.journal.publish({ type: "message.flagged", messageId: message.id, flags: stored });
    return { messageId: message.id, flags: stored };
  }

  /** The messages with a flag, newest first, from the whole conversation (what is not loaded on the screen too). */
  flagged(input: ChatFlaggedInput): ChatFlaggedOutput {
    this.assertEnabled();
    const found = this.stores.channelMessages.flagged(
      WEB_CONVERSATION_ID,
      input.flag,
      input.limit ?? CHAT_LIMITS.searchLimitDefault,
    );
    return {
      results: found.map((message) => ({
        messageId: message.id,
        seq: message.seq,
        at: message.at,
        role: message.role,
        excerpt: excerptOf(message, CHAT_LIMITS.excerptMax),
        flags: message.flags,
      })),
    };
  }

  // ---- files --------------------------------------------------------------------------------------

  private limits() {
    return fileLimitsOf(this.config());
  }

  /** `PUT /stream/chat-files`: the body is the file; the answer is its reference once the bytes are checked and stored. */
  async uploadFile(request: ModuleBlobRequest): Promise<unknown> {
    this.assertEnabled();
    const query = chatFilePutQuerySchema.safeParse(Object.fromEntries(request.query));
    if (!query.success) throw chatRefusal(ChatReason.InvalidInput, "The upload query is not valid.");
    const file = await this.files.write(
      {
        name: query.data.name,
        origin: "owner",
        conversationId: WEB_CONVERSATION_ID,
        limits: this.limits(),
        ...(query.data.recorded === "1" ? { recorded: true } : {}),
      },
      request.body,
    );
    return chatFilePutOutputSchema.parse({ file });
  }

  /** `GET /stream/chat-files/<id>`: the bytes with their headers, honoring `Range`. A link token, when given, is checked first. */
  async downloadFile(request: ModuleBlobRequest): Promise<ModuleBlobResponse> {
    this.assertEnabled();
    const query = chatFileGetQuerySchema.safeParse(Object.fromEntries(request.query));
    if (!query.success || request.id === null) {
      throw chatRefusal(ChatReason.InvalidInput, "The download query is not valid.");
    }
    const id = request.id;
    if (query.data.token !== undefined) this.links.verify(query.data.token, id);
    const ref = this.files.lookup(id);
    if (ref === null || !ref.available) throw chatRefusal(ChatReason.NotFound, "The file does not exist.");
    const range = parseRange(request.range, ref.size);
    if (range === "unsatisfiable") {
      return {
        status: 416,
        headers: { "content-range": `bytes */${ref.size}`, ...downloadSecurityHeaders() },
        body: null,
      };
    }
    const opened = await this.files.open(id, range ?? undefined);
    if (opened === null) throw chatRefusal(ChatReason.NotFound, "The file does not exist.");
    this.files.touch(id, this.clock.now());
    const inline = query.data.inline === "1" && ref.kind === "audio";
    const partial = range !== null;
    return {
      status: partial ? 206 : 200,
      headers: {
        "content-type": opened.ref.mime,
        "content-length": String(opened.range.end - opened.range.start),
        "accept-ranges": "bytes",
        "content-disposition": dispositionOf(inline ? "inline" : "attachment", opened.ref.name),
        ...(partial
          ? { "content-range": `bytes ${opened.range.start}-${opened.range.end - 1}/${opened.totalBytes}` }
          : {}),
        ...downloadSecurityHeaders(),
      },
      body: opened.stream,
    };
  }

  fileList(input: ChatFileListInput): ChatFileListOutput {
    this.assertEnabled();
    const records = this.stores.channelFiles.list(WEB_CONVERSATION_ID, {
      limit: input.limit ?? CHAT_LIMITS.fileListLimitDefault,
      origin: input.direction === "received" ? "owner" : "assistant",
      ...(input.before === undefined ? {} : { before: input.before }),
    });
    return {
      files: records.map((record) => ({
        ...fileRefOf(record),
        createdAt: record.createdAt,
        messageId: record.messageId,
      })),
    };
  }

  fileLink(input: ChatFileLinkInput): ChatFileLinkOutput {
    this.assertEnabled();
    const ref = this.files.lookup(input.fileId);
    if (ref === null || !ref.available) throw chatRefusal(ChatReason.NotFound, "The file does not exist.");
    return this.links.sign(input.fileId);
  }

  fileCleanup(input: ChatFileCleanupInput): Promise<ChatFileCleanupOutput> {
    this.assertEnabled();
    return this.files.cleanup({ ...input, now: this.clock.now() });
  }

  /** The store went past its warning percentage: a quiet notice for the chat. */
  quotaWarning(percent: number): void {
    this.adapter.publishNotice("files_quota_warning", t("webChannel.files.quotaWarning", { percent }));
  }

  /**
   * `wa_chat_send_file`: the assistant delivers a file it wrote to the owner's panel. Only a turn of the web
   * conversation may; the file must be a regular file inside the outbox folder (the real path is checked, so a link
   * cannot lead out). It is copied into the store by hash and appears as a card with name, size and download.
   */
  async sendFile(
    runId: string | null,
    input: { path: string; name?: string | undefined; caption?: string | undefined },
  ): Promise<{ fileId: string }> {
    this.assertEnabled();
    const turn = runId === null ? null : this.turns.webTurnOfRun(runId);
    if (turn === null) {
      throw new WaError("POLICY_DENIED", t("webChannel.files.sendNotWeb"), { reason: "not_web_turn" });
    }
    const { real, root } = await this.insideOutbox(input.path);
    const ref = await this.files.adopt(
      {
        name: input.name ?? basename(real),
        origin: "assistant",
        conversationId: WEB_CONVERSATION_ID,
        limits: this.limits(),
      },
      real,
      root,
    );
    const caption = input.caption?.trim() ? input.caption.trim() : null;
    this.adapter.deliverFile(ref, caption, turn.turnId);
    return { fileId: ref.id };
  }

  /**
   * A copy, in the panel chat, of a file a session's notice already sent to the owner on WhatsApp (outside any panel
   * turn). The file must be inside the outbox folder (the same check as `sendFile`); it is copied into the store by
   * hash and shown as an assistant message with the caption that went to WhatsApp. A file above the panel's limit is
   * not copied: the caption goes alone, with a short note that the file went to WhatsApp. The panel being off copies
   * nothing. Other refusals throw, and the caller treats them as a failed copy (never a failed delivery).
   */
  async mirrorFile(input: {
    path: string;
    name: string;
    caption: string | null;
  }): Promise<"mirrored" | "too_large" | "skipped"> {
    if (!this.config().enabled) return "skipped";
    const { real, root } = await this.insideOutbox(input.path);
    try {
      const ref = await this.files.adopt(
        { name: input.name, origin: "assistant", conversationId: WEB_CONVERSATION_ID, limits: this.limits() },
        real,
        root,
      );
      this.adapter.deliverFile(ref, input.caption?.trim() ? input.caption.trim() : null, null);
      return "mirrored";
    } catch (error) {
      const reason =
        error instanceof WaError ? (error.details as { reason?: string } | undefined)?.reason : null;
      if (reason !== ChatReason.FileTooLarge) throw error;
      const note = t("webChannel.files.tooLargeForPanel");
      const text = input.caption?.trim() ? `${input.caption.trim()}\n${note}` : note;
      await this.adapter.deliver({ kind: "text", text, replyTo: null, turnId: null, purpose: "reply" });
      return "too_large";
    }
  }

  /**
   * `wa_chat_get_message`: the whole text of one message of the panel chat, read in pages (`offset` and `limit` count
   * characters; `nextOffset` says where the next page starts, `null` when this one reaches the end). Nothing is ever
   * cut without saying so. The answer carries the trust mark of the message: an assistant message written by a turn
   * that read third-party text is data, and reading it taints the run like any other third-party read.
   */
  async readMessage(
    runId: string | null,
    input: { messageId: string; offset?: number | undefined; limit?: number | undefined },
  ): Promise<WebMessageRead> {
    this.assertEnabled();
    const turn = this.assertChatTurn(runId);
    const message = this.stores.channelMessages.get(WEB_CONVERSATION_ID, input.messageId);
    const quoted =
      message === null
        ? null
        : await this.adapter.quoteOf({ conversationId: WEB_CONVERSATION_ID, messageId: message.id });
    if (message === null || quoted === null) {
      throw new WaError("NOT_FOUND", t("webChannel.tools.notFound"), { reason: "message_not_found" });
    }
    const chars = [...quoted.text];
    const offset = Math.min(input.offset ?? 0, chars.length);
    const limit = input.limit ?? CHAT_LIMITS.readMessagePageDefault;
    const page = chars.slice(offset, offset + limit);
    const next = offset + page.length;
    const trust = trustOf(quoted);
    if (trust === "tainted") this.turns.markRunTainted?.(turn.runId);
    return {
      messageId: message.id,
      author: message.role,
      at: message.at,
      trust,
      trustNote: t(`webChannel.tools.trust.${trust}`),
      totalChars: chars.length,
      offset,
      returnedChars: page.length,
      nextOffset: next < chars.length ? next : null,
      text: page.join(""),
      files: quoted.files,
      quotes: message.replyTos.map((reply) => reply.id),
    };
  }

  /**
   * `wa_chat_quote_chain`: the messages a message quotes, then the ones those quote, breadth first, up to `depth` links
   * (at most `CHAT_LIMITS.quoteDepthMax`) and `limit` messages. It lists references only (id, author, time, size, trust,
   * who cites it): never a text, so a long chain costs the assistant almost nothing until it reads a message.
   */
  async quoteChain(
    runId: string | null,
    input: { messageId: string; depth?: number | undefined; limit?: number | undefined },
  ): Promise<WebQuoteChain> {
    this.assertEnabled();
    this.assertChatTurn(runId);
    const root = this.stores.channelMessages.get(WEB_CONVERSATION_ID, input.messageId);
    if (root === null) {
      throw new WaError("NOT_FOUND", t("webChannel.tools.notFound"), { reason: "message_not_found" });
    }
    const depthMax = Math.min(input.depth ?? CHAT_LIMITS.quoteDepthMax, CHAT_LIMITS.quoteDepthMax);
    const limit = Math.min(input.limit ?? CHAT_LIMITS.quoteCascadeMax, CHAT_LIMITS.quoteCascadeMax);
    const seen = new Map<string, WebQuoteChainItem>();
    let level: ChatMessage[] = [root];
    let truncated = false;
    for (let depth = 1; depth <= depthMax && level.length > 0; depth += 1) {
      const next: ChatMessage[] = [];
      for (const parent of level) {
        for (const cited of parent.replyTos) {
          const known = seen.get(cited.id);
          if (known !== undefined) {
            if (!known.citedBy.includes(parent.id)) known.citedBy.push(parent.id);
            continue;
          }
          if (seen.size >= limit) {
            truncated = true;
            continue;
          }
          const found = this.stores.channelMessages.get(WEB_CONVERSATION_ID, cited.id);
          const quoted =
            found === null
              ? null
              : await this.adapter.quoteOf({ conversationId: WEB_CONVERSATION_ID, messageId: found.id });
          if (found === null || quoted === null) continue;
          seen.set(found.id, {
            messageId: found.id,
            author: found.role,
            at: found.at,
            trust: trustOf(quoted),
            chars: [...quoted.text].length,
            files: quoted.files.length,
            depth,
            citedBy: [parent.id],
          });
          next.push(found);
        }
      }
      level = next;
    }
    const lastDepth = Math.max(0, ...[...seen.values()].map((item) => item.depth));
    return {
      rootId: root.id,
      items: [...seen.values()],
      // More links exist below the last depth shown, or the list hit the limit: ask again with other arguments.
      more: truncated || (lastDepth === depthMax && level.some((message) => message.replyTos.length > 0)),
    };
  }

  /**
   * `wa_chat_flag_attention`: the assistant says this turn's answer needs the owner's special attention, with a short
   * reason. Only a turn of the chat may; the answers and files the turn delivers after it carry the mark, and only the
   * mark (never the words) makes them a notification.
   */
  flagAttention(runId: string | null, input: { reason: string }): { flagged: true } {
    this.assertEnabled();
    const turn = this.assertChatTurn(runId);
    this.adapter.flagAttention(turn.turnId, input.reason);
    return { flagged: true };
  }

  /** The web turn that a run answers, or a refusal: the quote tools only work inside a turn of the chat. */
  private assertChatTurn(runId: string | null): { turnId: string; runId: string } {
    const turn = runId === null ? null : this.turns.webTurnOfRun(runId);
    if (turn === null || runId === null) {
      throw new WaError("POLICY_DENIED", t("webChannel.tools.notWeb"), { reason: "not_web_turn" });
    }
    return { turnId: turn.turnId, runId };
  }

  /**
   * The real path of a regular file strictly inside the outbox and the real outbox folder, or a refusal that does not
   * tell whether the path exists. The store opens the path once more and checks it against this folder again, so a
   * swap between the two steps cannot lead out.
   */
  private async insideOutbox(raw: string): Promise<{ real: string; root: string }> {
    const refuse = (): never => {
      throw new WaError("INVALID_INPUT", t("webChannel.files.outsideOutbox"), { reason: "outside_outbox" });
    };
    if (raw.includes("\0") || !isAbsolute(raw)) return refuse();
    const root = await realpath(this.outboxDir).catch(() => null);
    const real = await realpath(raw).catch(() => null);
    if (root === null || real === null) return refuse();
    const inside = relative(root, real);
    if (inside === "" || inside.startsWith("..") || isAbsolute(inside) || inside.split(sep)[0] === "..") {
      return refuse();
    }
    const info = await lstat(real).catch(() => null);
    if (info === null || !info.isFile()) return refuse();
    return { real, root };
  }

  /** A report the assistant published in a turn of the chat: a card that opens it. Any other run is not the chat's. */
  viewPublished(runId: string | null, view: { viewId: string; title: string }): void {
    if (!this.config().enabled || runId === null) return;
    const turn = this.turns.webTurnOfRun(runId);
    if (turn === null) return;
    this.adapter.deliverView(view, turn.turnId);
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

// ---- download headers ---------------------------------------------------------------------------

/** What every file answer carries: never sniffed, never cached, never allowed to run anything if a browser opened it. */
function downloadSecurityHeaders(): Record<string, string> {
  return {
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
    "content-security-policy": "default-src 'none'; sandbox",
  };
}

/** `attachment; filename="..."; filename*=UTF-8''...`: the plain name only has safe characters, the real one is encoded. */
function dispositionOf(kind: "attachment" | "inline", name: string): string {
  const plain = name.replace(/[^\x20-\x7e]|["\\%;]/g, "_");
  return `${kind}; filename="${plain}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}

/**
 * The byte range a `Range` header asks for, as `[start, end)`; `null` when there is none (or it is one the server does
 * not honor, which is allowed: it sends the whole file); `"unsatisfiable"` when it lies past the end.
 */
export function parseRange(
  header: string | null,
  size: number,
): { start: number; end: number } | "unsatisfiable" | null {
  if (header === null) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (match === null) return null;
  const [, from = "", to = ""] = match;
  if (from === "" && to === "") return null;
  if (from === "") {
    const suffix = Number(to);
    if (suffix === 0) return "unsatisfiable";
    return { start: Math.max(0, size - suffix), end: size };
  }
  const start = Number(from);
  if (start >= size) return "unsatisfiable";
  const end = to === "" ? size : Math.min(Number(to) + 1, size);
  return end <= start ? null : { start, end };
}
