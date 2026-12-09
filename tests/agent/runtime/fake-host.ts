/**
 * Fake runtime host (`WaApi & AssistantHost`, only what the assistant uses): stores messages, delivers
 * `onInbound` events, runs the ledger hooks BEFORE the "driver" and echoes everything the daemon sends to
 * the own chat, as WhatsApp does.
 */
import type {
  InboundEvent,
  InboundListener,
  LedgerPurpose,
  SelfChatSendHook,
  SelfSendLimiter,
} from "../../../src/core/agent-ports.js";
import type { Message } from "../../../src/core/types.js";

export const SELF = "5511900000000@s.whatsapp.net";

export class FakeHost {
  readonly hooks = new Set<SelfChatSendHook>();
  readonly listeners = new Set<InboundListener>();
  readonly messages: Message[] = [];
  readonly sent: { text: string; messageId: string; purpose: LedgerPurpose | undefined }[] = [];
  limiter: SelfSendLimiter | null = null;
  jid: string | null = SELF;
  autoEcho = true;
  clock = () => 1_800_000_000_000;
  private seq = 0;

  selfJid(): string | null {
    return this.jid;
  }

  onInbound(listener: InboundListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  registerSelfChatSend(hook: SelfChatSendHook): () => void {
    this.hooks.add(hook);
    return () => this.hooks.delete(hook);
  }

  setSelfSendLimiter(limiter: SelfSendLimiter | null): void {
    this.limiter = limiter;
  }

  async sendSelfText(input: {
    text: string;
    messageId: string;
    purpose?: LedgerPurpose;
  }): Promise<{ id: string; timestamp: number }> {
    this.limiter?.check();
    // WaService order: hooks (ledger) BEFORE the driver.
    for (const hook of this.hooks)
      hook({ messageId: input.messageId, chatJid: SELF, purpose: input.purpose ?? "reply" });
    this.sent.push({ text: input.text, messageId: input.messageId, purpose: input.purpose });
    if (this.autoEcho)
      queueMicrotask(() => this.deliver({ id: input.messageId, text: input.text, fromMe: true }));
    return { id: input.messageId, timestamp: this.clock() };
  }

  /** A new message, persisted and delivered to the listeners. */
  deliver(over: Partial<Message> & { id: string }, history = false): Message {
    this.seq += 1;
    const message: Message = {
      chatJid: SELF,
      senderJid: SELF,
      senderName: null,
      fromMe: true,
      timestamp: this.clock() - 500,
      kind: "text",
      text: "hello",
      quotedMessageId: null,
      forwarded: false,
      media: null,
      starred: false,
      edited: false,
      deleted: false,
      reactions: {},
      seq: this.seq,
      ...over,
    };
    this.messages.push(message);
    const event: InboundEvent = { message, history, receivedAt: this.clock() };
    for (const listener of [...this.listeners]) listener(event);
    return message;
  }

  /** Message already in the database before the assistant starts (startup sweep). */
  seed(over: Partial<Message> & { id: string }): Message {
    this.seq += 1;
    const message: Message = {
      chatJid: SELF,
      senderJid: SELF,
      senderName: null,
      fromMe: true,
      timestamp: this.clock() - 500,
      kind: "text",
      text: "hello",
      quotedMessageId: null,
      forwarded: false,
      media: null,
      starred: false,
      edited: false,
      deleted: false,
      reactions: {},
      seq: this.seq,
      ...over,
    };
    this.messages.push(message);
    return message;
  }

  async getNewMessages(input?: {
    sinceSeq?: number;
    limit?: number;
    chat?: string;
  }): Promise<{ items: Message[]; cursor: number }> {
    const latest = this.messages.reduce((max, m) => Math.max(max, m.seq), 0);
    if (input?.sinceSeq === undefined) return { items: [], cursor: latest };
    const limit = input.limit ?? 50;
    const items = this.messages.filter((m) => m.seq > (input.sinceSeq ?? 0)).slice(0, limit);
    return { items, cursor: items.length < limit ? latest : (items.at(-1)?.seq ?? latest) };
  }

  async getMessageContext(input: { messageId: string }): Promise<Message[]> {
    return this.messages.filter((m) => m.id === input.messageId);
  }

  async downloadMedia(): Promise<never> {
    throw new Error("not in tests");
  }
}
