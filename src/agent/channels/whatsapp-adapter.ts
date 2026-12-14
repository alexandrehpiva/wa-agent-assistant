/**
 * WhatsApp behind the channel interface (ADR 0005). It wraps what the pipeline used to call directly: the reply sender
 * (redaction, splitting, ledger, limiter and retry all stay inside it), the "typing" presence with its renewal every 8
 * seconds, and the lookup of a quoted message. What reaches WhatsApp does not change.
 */
import type { Clock, ReplySender } from "../../core/agent-ports.js";
import type { MessageTarget } from "../../core/api.js";
import type {
  ChannelAdapter,
  ChannelCapabilities,
  DeliveryReceipt,
  MessageRef,
  OutboundItem,
  QuotedText,
} from "../../core/channel-ports.js";
import type { Message } from "../../core/types.js";
import { WaError } from "../../core/types.js";
import { PresenceController, type PresenceState } from "../reply/presence.js";
import { DEFAULT_MAX_PART_CHARS } from "../reply/split.js";

const WHATSAPP_CAPABILITIES: ChannelCapabilities = {
  format: "whatsapp",
  maxPartChars: DEFAULT_MAX_PART_CHARS,
  streaming: false,
  buttons: false,
  files: true,
  voiceOut: true,
};

export interface WhatsAppAdapterDeps {
  reply: ReplySender;
  clock: Clock;
  /** Sends the "typing" state to the owner's own chat; absent means the channel shows no presence. */
  setTyping?: (state: PresenceState) => Promise<unknown>;
  /** `assistant.reply.typingIndicator`, read at each start. */
  typingEnabled: () => boolean;
  /** The owner's own chat and the way to read it; `selfJid` is `null` while WhatsApp is not connected. */
  host: {
    selfJid(): string | null;
    getMessageContext?(input: MessageTarget & { before?: number; after?: number }): Promise<Message[]>;
  };
  /** Is this message one the assistant sent (it is in the outbound ledger)? */
  isAssistantOutput: (chat: string, messageId: string) => boolean;
}

export class WhatsAppAdapter implements ChannelAdapter {
  readonly id = "whatsapp" as const;
  readonly capabilities = WHATSAPP_CAPABILITIES;
  private readonly presence: PresenceController;
  /** Ends of the activities in progress; `idle` closes the oldest, as the presence counts runs. */
  private readonly endActivity: (() => void)[] = [];

  constructor(private readonly deps: WhatsAppAdapterDeps) {
    this.presence = new PresenceController({
      send: (state) => deps.setTyping?.(state),
      enabled: () => deps.setTyping !== undefined && deps.typingEnabled(),
    });
  }

  async deliver(item: OutboundItem): Promise<DeliveryReceipt> {
    if (item.kind !== "text" && item.kind !== "notice") {
      // Files, voice notes and cards reach WhatsApp through their own services (send tools, approval cards), not here.
      throw new WaError("UNSUPPORTED", `The WhatsApp adapter does not deliver ${item.kind} items.`);
    }
    const purpose = item.kind === "notice" ? "notice" : (item.purpose ?? "reply");
    const sourceMessageId = item.kind === "text" ? item.sourceMessageId : null;
    const quotedMessageId = item.kind === "text" ? (item.replyTo?.messageId ?? null) : null;
    const sent = await this.deps.reply.reply({
      runId: item.turnId ?? null,
      text: item.text,
      purpose,
      ...(sourceMessageId ? { sourceMessageId } : {}),
      ...(quotedMessageId ? { quotedMessageId } : {}),
    });
    return { messageId: null, parts: sent.parts, deliveredAt: this.deps.clock.now() };
  }

  /** `working` starts one more activity, `idle` ends one: the indicator stays on until every activity is over. */
  setActivity(state: "idle" | "working"): void {
    if (state === "working") {
      this.endActivity.push(this.presence.begin());
      return;
    }
    this.endActivity.shift()?.();
  }

  /**
   * The text of a message of the owner's own chat. Who wrote it and whether the turn that wrote it read third-party
   * text is the conversation service's decision (it follows the outbound ledger), so `tainted` is not claimed here.
   */
  async quoteOf(ref: MessageRef): Promise<QuotedText | null> {
    const self = this.deps.host.selfJid();
    if (self === null) return null;
    const found = await this.deps.host.getMessageContext?.({
      chat: self,
      messageId: ref.messageId,
      before: 0,
      after: 0,
    });
    const text = found?.find((m) => m.id === ref.messageId)?.text ?? null;
    if (text === null) return null;
    return {
      messageId: ref.messageId,
      role: this.deps.isAssistantOutput(self, ref.messageId) ? "assistant" : "owner",
      text,
      tainted: false,
      files: [],
    };
  }

  /** Shutdown: stops the renewal and clears the indicator. */
  dispose(): void {
    this.endActivity.length = 0;
    this.presence.dispose();
  }
}
