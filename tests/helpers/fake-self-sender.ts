/**
 * Fake sender for the own chat (`SelfChatSender`): records sends, never touches the network and lets tests
 * check the "ledger before send" order through the same timeline.
 */
import type { LedgerPurpose, OutboundLedger, SelfChatSender } from "../../src/core/agent-ports.js";
import { WaError } from "../../src/core/types.js";

export interface SelfSend {
  text: string;
  messageId: string;
  purpose: LedgerPurpose | undefined;
  quotedId?: string;
  timestamp: number;
}

/** In-memory ledger that also feeds the timeline (`events`). */
export class FakeLedger implements OutboundLedger {
  readonly entries = new Map<string, { purpose: LedgerPurpose; runId: string | null }>();
  /** Source note recorded per part (only for the parts that came with one). */
  readonly sources = new Map<string, string>();

  constructor(private readonly events: string[] = []) {}

  register(entry: {
    messageId: string;
    chatJid: string;
    purpose: LedgerPurpose;
    runId: string | null;
    sourceMessageId?: string | null;
  }): void {
    this.events.push(`ledger:${entry.messageId}`);
    const key = `${entry.chatJid}|${entry.messageId}`;
    if (!this.entries.has(key)) this.entries.set(key, { purpose: entry.purpose, runId: entry.runId });
    if (entry.sourceMessageId && !this.sources.has(key)) this.sources.set(key, entry.sourceMessageId);
  }
  has(chatJid: string, messageId: string): boolean {
    return this.entries.has(`${chatJid}|${messageId}`);
  }
  prune(): number {
    return 0;
  }
}

export class FakeSelfSender implements SelfChatSender {
  readonly sent: SelfSend[] = [];
  /** Timeline shared with the ledger: `ledger:<id>` and `send:<id>` in real order. */
  readonly events: string[];
  jid: string | null = "5511900000000@s.whatsapp.net";
  /** If set, the next send fails with this error (and is not recorded in `sent`). */
  failNextWith: Error | null = null;
  private clock = 1_800_000_000_000;

  constructor(
    private readonly ledger?: OutboundLedger,
    events: string[] = [],
  ) {
    this.events = events;
  }

  selfJid(): string | null {
    return this.jid;
  }

  async sendSelfText(input: {
    text: string;
    messageId: string;
    purpose?: LedgerPurpose;
    quotedId?: string;
  }): Promise<{ id: string; timestamp: number }> {
    if (this.jid === null) throw new WaError("NOT_CONNECTED", "not connected");
    this.ledger?.register({
      messageId: input.messageId,
      chatJid: this.jid,
      purpose: input.purpose ?? "reply",
      runId: null,
    });
    this.events.push(`send:${input.messageId}`);
    if (this.failNextWith) {
      const error = this.failNextWith;
      this.failNextWith = null;
      throw error;
    }
    this.clock += 1000;
    this.sent.push({
      text: input.text,
      messageId: input.messageId,
      purpose: input.purpose,
      ...(input.quotedId !== undefined ? { quotedId: input.quotedId } : {}),
      timestamp: this.clock,
    });
    return { id: input.messageId, timestamp: this.clock };
  }
}
