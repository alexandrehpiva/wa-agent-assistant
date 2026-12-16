/**
 * Composition of the web channel: the journal, the adapter and the service, bound to the pipeline through the ports of
 * `core` and to the daemon through the module descriptor. The runtime builds it once the stores and the pipeline's chat
 * port exist, and calls `start()`.
 *
 * With `assistant.webChannel.enabled` false the channel does nothing: the routes answer `channel_disabled` and the adapter
 * is not in the registry, so no web turn can run. `refresh()` follows the setting again (the runtime calls it when the
 * configuration is applied).
 */
import type { Clock } from "../core/agent-ports.js";
import type { ChannelRegistry, ChatTurnPort, OwnerRequestLookup } from "../core/channel-ports.js";
import type { ChannelStores } from "../core/channel-store.js";
import type { FileStore } from "../core/file-store.js";
import { WebChannelAdapter } from "./adapter.js";
import { bindWebChannel } from "./descriptor.js";
import { FileLinks } from "./file-links.js";
import { ChatJournal } from "./journal.js";
import { WebChannelService } from "./service.js";
import type { WebChannelConfig, WebChannelLogger } from "./types.js";

export interface WebChannelDeps {
  stores: ChannelStores;
  turns: ChatTurnPort;
  registry: ChannelRegistry;
  config: () => WebChannelConfig;
  clock: Clock;
  logger?: WebChannelLogger;
  /** Did the turn that wrote an assistant message read third-party text? `null` or absent: unknown (treated as tainted). */
  isTurnTainted?: (turnId: string) => boolean | null;
  /** The chat's file store (the daemon builds it once, the reader and the turn port use the same one). */
  files: FileStore;
  /** The folder the assistant delivers files from (`wa_chat_send_file`). */
  outboxDir: string;
  /** The daemon's hub of owner requests, read when a message adjusts one (see `chatSend.ownerRequestKey`). */
  ownerRequests?: OwnerRequestLookup;
}

export interface WebChannel {
  readonly adapter: WebChannelAdapter;
  readonly journal: ChatJournal;
  readonly service: WebChannelService;
  /** Binds the routes and registers the adapter when the channel is on. */
  start(): void;
  /** Registers or removes the adapter to match the setting as it is now. */
  refresh(): void;
  /** Unbinds the routes and removes the adapter. */
  stop(): void;
}

export function createWebChannel(deps: WebChannelDeps): WebChannel {
  const journal = new ChatJournal({
    events: deps.stores.channelEvents,
    clock: deps.clock,
    ...(deps.logger ? { logger: deps.logger } : {}),
  });
  const adapter = new WebChannelAdapter({
    stores: deps.stores,
    journal,
    clock: deps.clock,
    ...(deps.logger ? { logger: deps.logger } : {}),
    ...(deps.isTurnTainted ? { isTurnTainted: deps.isTurnTainted } : {}),
  });
  const service = new WebChannelService({
    stores: deps.stores,
    turns: deps.turns,
    adapter,
    journal,
    config: deps.config,
    clock: deps.clock,
    files: deps.files,
    links: new FileLinks(() => deps.clock.now()),
    outboxDir: deps.outboxDir,
    ...(deps.ownerRequests ? { ownerRequests: deps.ownerRequests } : {}),
    ...(deps.logger ? { logger: deps.logger } : {}),
  });
  let unregister: (() => void) | null = null;

  const refresh = (): void => {
    const on = deps.config().enabled;
    if (on && unregister === null) unregister = deps.registry.register(adapter);
    if (!on && unregister !== null) {
      unregister();
      unregister = null;
    }
  };

  return {
    adapter,
    journal,
    service,
    start() {
      bindWebChannel(service);
      refresh();
    },
    refresh,
    stop() {
      unregister?.();
      unregister = null;
      bindWebChannel(null);
    },
  };
}

export { webChannelModule } from "./descriptor.js";
export { ChatFileStore, type FileStoreSettings, type WhatsAppMedia } from "./files.js";
export { webChannelInstructions } from "./instructions.js";
