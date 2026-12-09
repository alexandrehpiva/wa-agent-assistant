/**
 * InboxWatcher: feeds the pipeline with the messages of the owner's own chat. Two sources, one serial queue:
 * the startup sweep driven by a `seq` cursor (covers the time the daemon was down) and the live `onInbound`
 * events. A duplicate between the two is resolved by the inbox `begin` (INSERT OR IGNORE).
 *
 * First activation: the cursor jumps to the latest `seq` (the past is never re-run). An old history batch
 * (re-link) is dropped without an inbox row; whatever is old during the startup sweep becomes ONE digest.
 */
import type { AssistantHost, AssistantRuntimeDeps, Clock, InboundEvent } from "../../core/agent-ports.js";
import type { WaApi } from "../../core/api.js";
import type { AgentPipeline } from "../pipeline.js";
import type { AgentStoreEx } from "../store/agent-store.js";
import { candidateFromMessage } from "./candidate.js";
import type { LateMessages } from "./late-messages.js";

const CATCH_UP_PAGE = 50;
/** Page cap per sweep (bounds the work of a startup after a long time offline). */
const CATCH_UP_MAX_PAGES = 100;
/** The most messages the startup sweep reads (pages x page size). */
export const CATCH_UP_MAX_MESSAGES = CATCH_UP_MAX_PAGES * CATCH_UP_PAGE;

export interface WatcherDeps {
  host: Pick<WaApi, "getNewMessages"> & Pick<AssistantHost, "onInbound" | "selfJid">;
  pipeline: Pick<AgentPipeline, "ingest" | "digestStale"> & Partial<Pick<AgentPipeline, "announceOwner">>;
  /**
   * Single count of the stale messages from both paths, plus recovery of the backlog. Absent = the legacy behavior
   * (one notice at the end of the startup sweep; live ones stay without a notice).
   */
  late?: Pick<LateMessages, "note" | "settle">;
  store: Pick<AgentStoreEx, "inbox">;
  clock: Clock;
  logger: AssistantRuntimeDeps["logger"];
  maxRequestAgeMs(): number;
}

export class InboxWatcher {
  private unsubscribe: (() => void) | null = null;
  private chain: Promise<void> = Promise.resolve();
  private caughtUp = false;
  private stopped = false;

  constructor(private readonly deps: WatcherDeps) {}

  /** Subscribes to the events and runs the startup sweep. Failing here does not take the daemon down (the runtime isolates it). */
  async start(): Promise<void> {
    this.stopped = false;
    this.unsubscribe = this.deps.host.onInbound((event) => this.onEvent(event));
    await this.run(() => this.catchUp());
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /** Waits for the internal queue to drain (tests and shutdown). */
  async flush(): Promise<void> {
    await this.chain;
  }

  private onEvent(event: InboundEvent): void {
    if (this.stopped) return;
    const self = this.deps.host.selfJid();
    // Not yet connected at startup: the first live message triggers the sweep that was missed.
    if (self !== null && event.message.chatJid !== self) {
      // Other chats produce no work. The cursor advances inside the queue (same order as the owner's messages, never
      // skipping one not yet ingested) and only after the sweep (never skipping what was missed).
      const { seq } = event.message;
      void this.run(async () => {
        if (this.caughtUp) this.deps.store.inbox.setCursor(seq);
      });
      return;
    }
    void this.run(async () => {
      if (!this.caughtUp) await this.catchUp();
      this.handleEvent(event);
    });
  }

  private handleEvent(event: InboundEvent): void {
    const now = this.deps.clock.now();
    const { message } = event;
    // Old history batch (re-link): it becomes neither an inbox row nor a digest.
    if (event.history && now - message.timestamp > this.deps.maxRequestAgeMs()) {
      this.deps.logger.debug({ seq: message.seq }, "dropping an old history message");
      return;
    }
    const outcome = this.deps.pipeline.ingest(candidateFromMessage(message, "phone", event.receivedAt));
    // The backlog arriving live after a reconnect without a restart joins the same count.
    if (!outcome.decision.trigger && outcome.decision.reason === "stale") {
      this.deps.late?.note(message.id, message.timestamp);
    }
  }

  /** Serializes the tasks and isolates errors (a faulty listener never affects the daemon's ingestion). */
  private run(task: () => Promise<void>): Promise<void> {
    this.chain = this.chain.then(task).catch((error) => {
      this.deps.logger.error(
        { err: error instanceof Error ? error.message : String(error) },
        "assistant inbox watcher failed",
      );
    });
    return this.chain;
  }

  private async catchUp(): Promise<void> {
    const self = this.deps.host.selfJid();
    if (self === null) return;
    const { inbox } = this.deps.store;
    if (inbox.cursor() === 0) {
      // First activation: nothing from the past is re-run.
      const latest = await this.deps.host.getNewMessages();
      inbox.setCursor(latest.cursor);
      this.caughtUp = true;
      return;
    }
    let stale = 0;
    let oldestAgeMs = 0;
    let scanned = 0;
    let hitLimit = false;
    for (let page = 0; page < CATCH_UP_MAX_PAGES; page++) {
      const result = await this.deps.host.getNewMessages({
        sinceSeq: inbox.cursor(),
        chat: self,
        includeFromMe: true,
        limit: CATCH_UP_PAGE,
      });
      const now = this.deps.clock.now();
      for (const message of result.items) {
        const outcome = this.deps.pipeline.ingest(candidateFromMessage(message, "phone", now));
        scanned += 1;
        if (!outcome.decision.trigger && outcome.decision.reason === "stale") {
          stale += 1;
          oldestAgeMs = Math.max(oldestAgeMs, now - message.timestamp);
          this.deps.late?.note(message.id, message.timestamp);
        }
      }
      const before = inbox.cursor();
      inbox.setCursor(result.cursor);
      if (result.items.length < CATCH_UP_PAGE || inbox.cursor() === before) break;
      if (page === CATCH_UP_MAX_PAGES - 1) hitLimit = true;
    }
    this.caughtUp = true;
    // The sweep cap must not pass silently (whatever came after it was not read).
    if (hitLimit) {
      this.deps.logger.warn(
        { event: "catch_up_limit", scanned, limit: CATCH_UP_MAX_MESSAGES },
        "the startup sweep stopped at its limit; later messages were not read",
      );
      await this.deps.pipeline.announceOwner?.(
        `I was offline for a long time and could only read the first ${CATCH_UP_MAX_MESSAGES} messages of the chat; anything newer was not read. If something important went unanswered, just let me know.`,
      );
    }
    if (this.deps.late) this.deps.late.settle();
    else if (stale > 0) await this.deps.pipeline.digestStale(stale, oldestAgeMs);
  }
}
