/**
 * The chat relay: ONE subscription to the assistant's `GET /stream/chat-events` shared by every open browser stream.
 *
 * - It keeps the subscription while at least one browser is attached or the assistant has approvals waiting, and
 *   resubscribes after `after=<last id>` when the link drops, with a growing pause.
 * - It keeps a ring of the last 1000 stored events. A browser that reconnects inside the ring is served from it; one
 *   that is older asks the assistant for the journal.
 * - Text deltas and snapshots take no id of their own (they carry the id of the last stored event) and are not stored:
 *   the relay adds the deltas of the running turn so a browser that arrives mid-turn gets one snapshot of the text so far.
 * - It tells the assistant how many browsers are open (`chatPresence`): when the count changes (after 2 s of quiet) and
 *   every 30 s, so the assistant knows whether an approval can wait for the screen.
 * - It says whether the link to the assistant is up with its own `chat.connection` event (not an assistant event).
 *
 * Nothing here reads the text of a message to decide anything: events are forwarded as they are.
 */
import {
  CHAT_CONNECTION_EVENT_TYPE,
  CHAT_STREAM,
  CHAT_UNSTORED_EVENT_TYPES,
  type ChatConnectionEvent,
  ChatConnectionReason,
  type ChatEvent,
  ChatEventType,
  WEB_CONVERSATION_ID,
} from "@wa-agent/contracts";
import type {
  ChatDaemonPort,
  ChatRelay,
  ChatRelayMessage,
  ChatRelaySink,
  ChatStreamHandle,
  ChatSubscription,
  TimerHandle,
  Timers,
} from "../contracts/chat.js";
import { DaemonRpcError } from "../contracts/daemon-errors.js";

export interface ChatRelayOptions {
  daemon: ChatDaemonPort;
  timers: Timers;
  /** Clock in epoch ms, for the `chat.connection` event. */
  now?: () => number;
  /** Events kept for reconnections (default 1000). */
  ringSize?: number;
  /** First pause before resubscribing, doubled up to `retryMaxMs` (defaults 1 s and 30 s). */
  retryBaseMs?: number;
  retryMaxMs?: number;
  /** Pause before looking again at an assistant whose web channel is off (default 60 s). */
  disabledRetryMs?: number;
  /** How long a browser waits for the journal of a long absence before it goes on without it (default 10 s). */
  journalWaitMs?: number;
  /** Quiet time before a changed tab count is reported, and the period of the refresh (defaults 2 s and 30 s). */
  presenceDebounceMs?: number;
  presenceRefreshMs?: number;
  /** True while something other than a browser needs the subscription (Web Push, with every browser closed). */
  keepAlive?: () => boolean;
  /** Told of every stored event, in order, once: the one place Web Push listens to the assistant. Must not throw. */
  observer?: (event: ChatEvent) => void;
}

interface Client {
  sink: ChatRelaySink;
  /** Highest stored event id this client has been given; nothing at or below it is sent again. */
  sentUpTo: number;
  /** While the journal of a long absence loads, what arrives live waits here, in order. */
  buffer: ChatRelayMessage[] | null;
}

interface RunningTurn {
  turnId: string;
  /** The text so far, or `null` when a gap means it is not known (the assistant's snapshot will say). */
  text: string | null;
}

const UNSTORED = new Set<string>(CHAT_UNSTORED_EVENT_TYPES);

/** Defaults of the pauses of the relay (each can be changed through its options). */
const DEFAULT_RETRY_BASE_MS = 1000;
const DEFAULT_RETRY_MAX_MS = 30_000;
/** How long to wait before looking again at an assistant whose web channel is off. */
const DEFAULT_DISABLED_RETRY_MS = 60_000;
/** The longest the journal of a long-absent browser is waited for. */
const DEFAULT_JOURNAL_WAIT_MS = 10_000;

function isStored(event: ChatEvent): boolean {
  return !UNSTORED.has(event.type);
}

/** Why a failure means the link is down: the web channel being off is told apart, the rest is "unavailable". */
function reasonOf(error: unknown): ChatConnectionReason {
  if (error instanceof DaemonRpcError && error.details.reason === "channel_disabled") {
    return ChatConnectionReason.ChannelDisabled;
  }
  return ChatConnectionReason.Unavailable;
}

export function createChatRelay(options: ChatRelayOptions): ChatRelay {
  return new Relay(options);
}

class Relay implements ChatRelay {
  private readonly daemon: ChatDaemonPort;
  private readonly timers: Timers;
  private readonly now: () => number;
  private readonly ringSize: number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;
  private readonly disabledRetryMs: number;
  private readonly journalWaitMs: number;
  private readonly presenceDebounceMs: number;
  private readonly presenceRefreshMs: number;
  private readonly keepAlive: () => boolean;
  private readonly observer: ((event: ChatEvent) => void) | null;

  private readonly clients = new Set<Client>();
  private ring: ChatEvent[] = [];
  /** Highest stored id seen, or `null` before the first look at the assistant. */
  private lastId: number | null = null;
  /** Where the first subscription starts when no event was seen yet (the resume point of the first browser). */
  private seedAfter: number | null = null;
  private turn: RunningTurn | null = null;
  private readonly pendingApprovals = new Set<string>();

  private stream: ChatStreamHandle | null = null;
  /** Bumped at every subscription, so a late call of an old stream is ignored. */
  private generation = 0;
  private connecting = false;
  private retryTimer: TimerHandle | null = null;
  private attempt = 0;
  /** `null` until the first attempt has an outcome. */
  private connection: { connected: boolean; reason: ChatConnectionReason | null } | null = null;

  private presenceTimer: TimerHandle | null = null;
  private presenceInterval: TimerHandle | null = null;
  private lastReported: number | null = null;
  private closed = false;

  constructor(options: ChatRelayOptions) {
    this.daemon = options.daemon;
    this.timers = options.timers;
    this.now = options.now ?? Date.now;
    this.ringSize = options.ringSize ?? CHAT_STREAM.relayRingSize;
    this.retryBaseMs = options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
    this.retryMaxMs = options.retryMaxMs ?? DEFAULT_RETRY_MAX_MS;
    this.disabledRetryMs = options.disabledRetryMs ?? DEFAULT_DISABLED_RETRY_MS;
    this.journalWaitMs = options.journalWaitMs ?? DEFAULT_JOURNAL_WAIT_MS;
    this.presenceDebounceMs = options.presenceDebounceMs ?? CHAT_STREAM.presenceDebounceMs;
    this.presenceRefreshMs = options.presenceRefreshMs ?? CHAT_STREAM.presenceRefreshMs;
    this.keepAlive = options.keepAlive ?? (() => false);
    this.observer = options.observer ?? null;
  }

  /* ---------- browsers ---------- */

  async subscribe(resumeFrom: number | null, sink: ChatRelaySink): Promise<ChatSubscription> {
    // A resume point past the newest event the assistant has is not one it ever sent (another journal, a damaged
    // header): it is treated as no resume point, so the browser is not left deaf waiting for ids that never come.
    const lastEventId =
      resumeFrom !== null && this.lastId !== null && resumeFrom > this.lastId ? null : resumeFrom;
    const client: Client = { sink, sentUpTo: lastEventId ?? this.lastId ?? 0, buffer: null };
    this.clients.add(client);
    if (this.lastId === null && this.seedAfter === null) this.seedAfter = lastEventId;
    // A browser with no resume point wants only what happens from now on; while the relay is not following the
    // assistant it does not know where "now" is, so it asks.
    const covered = lastEventId === null ? this.connection?.connected === true : this.covers(lastEventId);
    if (covered) {
      this.deliverStart(client, lastEventId);
    } else {
      client.buffer = [];
      await this.catchUp(client, lastEventId);
    }
    this.schedulePresence();
    this.clearRetry();
    this.ensureStream();
    return {
      unsubscribe: () => {
        if (!this.clients.delete(client)) return;
        this.schedulePresence();
        this.maybeStop();
      },
    };
  }

  async start(): Promise<void> {
    try {
      const state = await this.daemon.state();
      for (const approval of state.pendingApprovals) this.pendingApprovals.add(approval.approvalId);
      this.ensureStream();
    } catch {
      // The assistant is not there yet or its web channel is off: the first browser starts the subscription.
    }
  }

  wake(): void {
    this.ensureStream();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.clients.clear();
    this.stopStream();
    this.clearRetry();
    this.clearPresence();
  }

  /** The browser is up to date when the ring (or the stream about to start) reaches back to what it last saw. */
  private covers(lastEventId: number): boolean {
    // Before the first look at the assistant the stream will start at the first resume point seen (`seedAfter`), so a
    // browser is covered only when it resumes from there or later; with no seed nothing is known and the journal is read.
    if (this.lastId === null) return this.seedAfter !== null && lastEventId >= this.seedAfter;
    if (lastEventId >= this.lastId) return true;
    const first = this.ring[0];
    return first !== undefined && first.id <= lastEventId + 1;
  }

  /** Synchronous start of a browser the ring covers: connection state, what it missed, the snapshot. */
  private deliverStart(client: Client, lastEventId: number | null): void {
    if (this.connection !== null) this.emit(client, this.connectionMessage());
    if (lastEventId !== null) this.sendRing(client);
    this.sendSnapshot(client);
  }

  private sendRing(client: Client): void {
    for (const event of this.ring) {
      if (event.id > client.sentUpTo) this.deliver(client, { kind: "event", event });
    }
  }

  private sendSnapshot(client: Client): void {
    const turn = this.turn;
    if (turn === null || turn.text === null) return;
    const snapshot: ChatEvent = {
      type: ChatEventType.AssistantSnapshot,
      id: this.lastId ?? 0,
      at: this.now(),
      conversationId: WEB_CONVERSATION_ID,
      turnId: turn.turnId,
      text: turn.text,
    };
    this.emit(client, { kind: "event", event: snapshot });
  }

  /**
   * A browser the ring cannot serve: one that has been away longer than the ring remembers gets the journal of the
   * assistant; one with no resume point gets the assistant's current last id as its starting line.
   */
  private async catchUp(client: Client, lastEventId: number | null): Promise<void> {
    let missed: ChatEvent[] = [];
    try {
      if (lastEventId === null) client.sentUpTo = (await this.daemon.state()).lastEventId;
      else missed = await this.readJournal(lastEventId);
    } catch {
      // The assistant did not answer: the browser goes on from the live stream and reloads its page when the link is back.
    }
    const waiting = client.buffer ?? [];
    client.buffer = null;
    if (this.connection !== null) this.emit(client, this.connectionMessage());
    for (const event of missed) {
      if (event.id > client.sentUpTo) this.deliver(client, { kind: "event", event });
    }
    this.sendRing(client);
    const snapshotFollows = this.turn !== null && this.turn.text !== null;
    for (const message of waiting) {
      if (
        snapshotFollows &&
        message.kind === "event" &&
        message.event.type === ChatEventType.AssistantDelta
      ) {
        continue;
      }
      this.deliver(client, message);
    }
    this.sendSnapshot(client);
  }

  /** Reads the journal after `after`, up to where the assistant is now, over a stream of its own. */
  private async readJournal(after: number): Promise<ChatEvent[]> {
    const target = (await this.daemon.state()).lastEventId;
    if (target <= after) return [];
    return new Promise<ChatEvent[]>((resolve) => {
      const events: ChatEvent[] = [];
      let finished = false;
      let handle: ChatStreamHandle | null = null;
      const timer = this.timers.setTimeout(() => finish(), this.journalWaitMs);
      const finish = (): void => {
        if (finished) return;
        finished = true;
        this.timers.clearTimeout(timer);
        handle?.close();
        resolve(events);
      };
      handle = this.daemon.openEventStream(after, {
        onOpen: () => undefined,
        onEvent: (event) => {
          if (event.type === ChatEventType.AssistantSnapshot) return finish();
          if (!isStored(event)) return;
          if (event.id > after) events.push(event);
          if (event.id >= target) finish();
        },
        onEnd: () => finish(),
      });
    });
  }

  /** Hands a message to a client now, or keeps it in order while the client's journal loads. A stored event goes once. */
  private deliver(client: Client, message: ChatRelayMessage): void {
    if (client.buffer !== null) {
      client.buffer.push(message);
      return;
    }
    if (message.kind === "event" && isStored(message.event)) {
      if (message.event.id <= client.sentUpTo) return;
      client.sentUpTo = message.event.id;
    }
    this.emit(client, message);
  }

  /** A sink that throws belongs to a connection that is gone: the client is let go instead of stopping the others. */
  private emit(client: Client, message: ChatRelayMessage): void {
    try {
      client.sink(message);
    } catch {
      if (this.clients.delete(client)) this.schedulePresence();
    }
  }

  private broadcast(message: ChatRelayMessage): void {
    for (const client of [...this.clients]) this.deliver(client, message);
  }

  private connectionMessage(): ChatRelayMessage {
    const state = this.connection ?? { connected: false, reason: ChatConnectionReason.Unavailable };
    const connection: ChatConnectionEvent = {
      type: CHAT_CONNECTION_EVENT_TYPE,
      at: this.now(),
      connected: state.connected,
      reason: state.connected ? null : state.reason,
    };
    return { kind: "connection", connection };
  }

  private setConnection(connected: boolean, reason: ChatConnectionReason | null): void {
    const next = { connected, reason: connected ? null : (reason ?? ChatConnectionReason.Unavailable) };
    if (this.connection?.connected === next.connected && this.connection.reason === next.reason) return;
    this.connection = next;
    this.broadcast(this.connectionMessage());
  }

  /* ---------- the subscription to the assistant ---------- */

  private wanted(): boolean {
    return !this.closed && (this.clients.size > 0 || this.pendingApprovals.size > 0 || this.keepAlive());
  }

  private ensureStream(): void {
    if (!this.wanted() || this.stream !== null || this.connecting || this.retryTimer !== null) return;
    this.connecting = true;
    this.connect().finally(() => {
      this.connecting = false;
    });
  }

  private async connect(): Promise<void> {
    let after: number | null;
    try {
      const state = await this.daemon.state();
      this.pendingApprovals.clear();
      for (const approval of state.pendingApprovals) this.pendingApprovals.add(approval.approvalId);
      if (this.lastId === null) {
        after = Math.min(this.seedAfter ?? state.lastEventId, state.lastEventId);
        this.lastId = after;
      } else {
        after = this.lastId;
      }
      // A browser that attached before the first look may carry a point the assistant never reached.
      for (const client of this.clients) {
        if (client.sentUpTo > state.lastEventId) client.sentUpTo = state.lastEventId;
      }
    } catch (error) {
      this.failed(reasonOf(error));
      return;
    }
    if (!this.wanted()) return;
    const generation = ++this.generation;
    this.stream = this.daemon.openEventStream(after, {
      onOpen: () => {
        if (generation !== this.generation) return;
        this.attempt = 0;
        this.setConnection(true, null);
        this.startPresence();
      },
      onEvent: (event) => {
        if (generation === this.generation) this.handle(event);
      },
      onEnd: (error) => {
        if (generation !== this.generation) return;
        this.stream = null;
        this.turn = null;
        this.failed(error === null ? ChatConnectionReason.Unavailable : reasonOf(error));
      },
    });
  }

  /** The link is down: say so, and look again after a pause that grows. */
  private failed(reason: ChatConnectionReason): void {
    this.setConnection(false, reason);
    if (!this.wanted()) return;
    const pause =
      reason === ChatConnectionReason.ChannelDisabled
        ? this.disabledRetryMs
        : Math.min(this.retryMaxMs, this.retryBaseMs * 2 ** this.attempt);
    this.attempt += 1;
    this.retryTimer = this.timers.setTimeout(() => {
      this.retryTimer = null;
      this.ensureStream();
    }, pause);
  }

  private stopStream(): void {
    this.generation += 1;
    this.stream?.close();
    this.stream = null;
    this.turn = null;
  }

  private clearRetry(): void {
    if (this.retryTimer === null) return;
    this.timers.clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  /** Nobody needs the subscription any more: tell the assistant the screen is empty, then let go. */
  private maybeStop(): void {
    if (this.wanted()) return;
    if (this.connection?.connected === true && this.lastReported !== 0) this.report(0);
    this.stopStream();
    this.clearRetry();
    this.clearPresence();
    this.connection = null;
    this.attempt = 0;
  }

  /* ---------- events ---------- */

  private handle(event: ChatEvent): void {
    if (event.type === ChatEventType.AssistantDelta) {
      this.trackDelta(event.turnId, event.offset, event.text);
      this.broadcast({ kind: "event", event });
      return;
    }
    if (event.type === ChatEventType.AssistantSnapshot) {
      this.turn = { turnId: event.turnId, text: event.text };
      this.broadcast({ kind: "event", event });
      return;
    }
    if (this.lastId !== null && event.id <= this.lastId) return;
    if (this.lastId !== null && event.id !== this.lastId + 1) this.ring = [];
    this.lastId = event.id;
    this.ring.push(event);
    if (this.ring.length > this.ringSize) this.ring.shift();
    this.track(event);
    this.broadcast({ kind: "event", event });
    try {
      this.observer?.(event);
    } catch {
      // What listens besides the browsers must never stop the chat.
    }
    this.maybeStop();
  }

  private trackDelta(turnId: string, offset: number, text: string): void {
    const turn = this.turn;
    if (turn === null || turn.turnId !== turnId || turn.text === null) return;
    if (offset > turn.text.length) turn.text = null;
    else turn.text = turn.text.slice(0, offset) + text;
  }

  private track(event: ChatEvent): void {
    switch (event.type) {
      case ChatEventType.TurnStarted:
        this.turn = { turnId: event.turnId, text: "" };
        break;
      case ChatEventType.AssistantMessage:
      case ChatEventType.TurnFinished:
      case ChatEventType.TurnFailed:
        if (this.turn?.turnId === event.turnId) this.turn = null;
        break;
      case ChatEventType.ApprovalRequested:
        this.pendingApprovals.add(event.approvalId);
        break;
      case ChatEventType.ApprovalResolved:
        this.pendingApprovals.delete(event.approvalId);
        break;
      default:
        break;
    }
  }

  /* ---------- presence ---------- */

  private startPresence(): void {
    this.report(this.clients.size);
    if (this.presenceInterval !== null) return;
    this.presenceInterval = this.timers.setInterval(() => {
      if (this.connection?.connected === true) this.report(this.clients.size);
    }, this.presenceRefreshMs);
  }

  /** The tab count changed: say so once it has been quiet for the debounce. */
  private schedulePresence(): void {
    if (this.presenceTimer !== null) this.timers.clearTimeout(this.presenceTimer);
    this.presenceTimer = this.timers.setTimeout(() => {
      this.presenceTimer = null;
      if (this.connection?.connected === true && this.lastReported !== this.clients.size) {
        this.report(this.clients.size);
      }
    }, this.presenceDebounceMs);
  }

  private report(openTabs: number): void {
    this.lastReported = openTabs;
    this.daemon.presence(openTabs).catch(() => {
      // Not told: the assistant treats a count it did not refresh for 90 s as zero.
      this.lastReported = null;
    });
  }

  private clearPresence(): void {
    if (this.presenceTimer !== null) this.timers.clearTimeout(this.presenceTimer);
    if (this.presenceInterval !== null) this.timers.clearInterval(this.presenceInterval);
    this.presenceTimer = null;
    this.presenceInterval = null;
    this.lastReported = null;
  }
}
