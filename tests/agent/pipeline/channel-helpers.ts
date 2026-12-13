/**
 * An in-memory channel for the pipeline tests: it stands where the web adapter will stand, records what the pipeline
 * hands it and says nothing to any chat. Its `format` is WhatsApp on purpose in the parity test (the formatting step of
 * the web channel is a later slice), so the text it records can be compared with what WhatsApp got.
 */

import type { InboundCandidate } from "../../../src/core/agent-ports.js";
import type {
  ChannelAdapter,
  ChannelCapabilities,
  DeliveryReceipt,
  MessageRef,
  OutboundItem,
  QuotedText,
} from "../../../src/core/channel-ports.js";
import { candidate } from "./helpers.js";

export class MemoryChannel implements ChannelAdapter {
  readonly id = "web" as const;
  readonly capabilities: ChannelCapabilities = {
    format: "markdown",
    maxPartChars: null,
    streaming: false,
    buttons: true,
    files: true,
    voiceOut: false,
  };
  readonly items: OutboundItem[] = [];
  readonly activity: ("idle" | "working")[] = [];
  readonly quotes = new Map<string, QuotedText>();

  async deliver(item: OutboundItem): Promise<DeliveryReceipt> {
    this.items.push(item);
    return { messageId: `web-${this.items.length}`, parts: 1, deliveredAt: 0 };
  }

  setActivity(state: "idle" | "working"): void {
    this.activity.push(state);
  }

  async quoteOf(ref: MessageRef): Promise<QuotedText | null> {
    return this.quotes.get(ref.messageId) ?? null;
  }

  /** The text of every text and notice item, in the order delivered. */
  texts(): string[] {
    return this.items.flatMap((item) => (item.kind === "text" || item.kind === "notice" ? [item.text] : []));
  }
}

/** A request of the owner in the web conversation, as the pipeline receives it. */
export function webCandidate(over: Partial<InboundCandidate> = {}): InboundCandidate {
  return candidate({ source: "web", conversationId: "web", ...over });
}
