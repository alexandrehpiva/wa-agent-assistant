/**
 * The pipeline's list of channels (ADR 0005): one adapter per channel, found by the id of the conversation a turn
 * belongs to. The WhatsApp adapter is registered by the pipeline itself; the web adapter is registered by whoever
 * turns the web channel on.
 */
import type { ChannelAdapter, ChannelId, ChannelRegistry } from "../../core/channel-ports.js";

export class InMemoryChannelRegistry implements ChannelRegistry {
  private readonly adapters = new Map<ChannelId, ChannelAdapter>();

  register(adapter: ChannelAdapter): () => void {
    this.adapters.set(adapter.id, adapter);
    return () => {
      // Only the adapter that was registered may remove itself: a replacement stays.
      if (this.adapters.get(adapter.id) === adapter) this.adapters.delete(adapter.id);
    };
  }

  get(id: ChannelId): ChannelAdapter | null {
    return this.adapters.get(id) ?? null;
  }
}
