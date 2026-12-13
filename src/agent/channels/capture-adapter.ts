/**
 * The adapter behind `wa agent simulate --reply capture`: the text the assistant would send goes into an array, never
 * to a chat. It replaces the array that used to be threaded through the pipeline; what the command prints is the same.
 * Nothing is redacted or split here, as before: the captured text is what the pipeline produced.
 */

import type { Clock } from "../../core/agent-ports.js";
import type {
  ChannelAdapter,
  ChannelCapabilities,
  DeliveryReceipt,
  OutboundItem,
} from "../../core/channel-ports.js";
import { WaError } from "../../core/types.js";

const CAPTURE_CAPABILITIES: ChannelCapabilities = {
  format: "whatsapp",
  maxPartChars: null,
  streaming: false,
  buttons: false,
  files: false,
  voiceOut: false,
};

export class CaptureAdapter implements ChannelAdapter {
  readonly id = "whatsapp" as const;
  readonly capabilities = CAPTURE_CAPABILITIES;

  constructor(
    private readonly sink: string[],
    private readonly clock: Clock,
  ) {}

  async deliver(item: OutboundItem): Promise<DeliveryReceipt> {
    if (item.kind !== "text" && item.kind !== "notice") {
      throw new WaError("UNSUPPORTED", `The capture adapter only takes text, not ${item.kind}.`);
    }
    this.sink.push(item.text);
    return { messageId: null, parts: 1, deliveredAt: this.clock.now() };
  }

  setActivity(): void {
    // Nothing is shown anywhere while a captured request runs.
  }
}
