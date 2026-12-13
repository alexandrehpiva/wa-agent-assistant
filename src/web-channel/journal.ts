/**
 * The event journal of the web conversation (spec 1.6). Every structural event takes the next integer id of the
 * conversation, with no gap, and is stored for seven days; text deltas are never stored. A subscriber that resumes
 * gets what it missed, then (when a turn is running) one `assistant.snapshot` that carries the id of the last stored
 * event without taking a new one, then the live events.
 *
 * Replay, snapshot and registration happen in one synchronous step, so nothing can fall between them.
 */
import {
  CHAT_STREAM,
  type ChatEvent,
  type ChatEventBody,
  ChatEventType,
  type ChatStreamLine,
  chatEventSchema,
  WEB_CONVERSATION_ID,
} from "@wa-agent/contracts";
import type { Clock } from "../core/agent-ports.js";
import type { ChannelEventStore, JournalEntry } from "../core/channel-store.js";
import { noopWebChannelLogger, type WebChannelLogger } from "./types.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Rows read per step while replaying. */
const REPLAY_PAGE = 500;

/** The turn that is running right now and the text it has written so far (given by the adapter). */
export interface RunningTurnSnapshot {
  turnId: string;
  text: string;
}

export type JournalListener = (line: ChatStreamLine) => void;

export interface ChatJournalOptions {
  events: ChannelEventStore;
  clock: Clock;
  logger?: WebChannelLogger;
}

export class ChatJournal {
  private readonly events: ChannelEventStore;
  private readonly clock: Clock;
  private readonly logger: WebChannelLogger;
  private readonly listeners = new Set<JournalListener>();
  private last: number | null = null;
  private snapshotSource: () => RunningTurnSnapshot | null = () => null;

  constructor(options: ChatJournalOptions) {
    this.events = options.events;
    this.clock = options.clock;
    this.logger = options.logger ?? noopWebChannelLogger;
  }

  /** Where the journal asks for the running turn when a subscriber arrives. */
  setSnapshotSource(source: () => RunningTurnSnapshot | null): void {
    this.snapshotSource = source;
  }

  /** The id of the last stored event, or 0 when there is none. */
  lastId(): number {
    if (this.last === null) this.last = this.events.lastSeq(WEB_CONVERSATION_ID);
    return this.last;
  }

  /** Stores a structural event with the next id and hands it to the live subscribers. Throws on a body that breaks the contract. */
  publish(body: ChatEventBody): ChatEvent {
    if (body.type === ChatEventType.AssistantDelta || body.type === ChatEventType.AssistantSnapshot) {
      throw new Error(`${body.type} is not stored; use publishDelta`);
    }
    const { type, ...payload } = body;
    const at = this.clock.now();
    // Checked before it is stored: a malformed event must never enter the journal.
    chatEventSchema.parse({ id: 0, at, conversationId: WEB_CONVERSATION_ID, type, ...payload });
    const entry = this.events.append(WEB_CONVERSATION_ID, { type, payload, at });
    this.last = entry.seq;
    const event = chatEventSchema.parse({
      id: entry.seq,
      at: entry.at,
      conversationId: WEB_CONVERSATION_ID,
      type,
      ...payload,
    });
    this.fanOut(event);
    return event;
  }

  /** Hands a text delta to the live subscribers. Not stored; it carries the id of the last stored event. */
  publishDelta(turnId: string, offset: number, text: string): void {
    this.fanOut(
      chatEventSchema.parse({
        id: this.lastId(),
        at: this.clock.now(),
        conversationId: WEB_CONVERSATION_ID,
        type: ChatEventType.AssistantDelta,
        turnId,
        offset,
        text,
      }),
    );
  }

  /**
   * Starts a stream for a client. `after` is the id the client already has (`null` = start live, nothing replayed).
   * Returns the function that stops it. A listener that throws is dropped.
   */
  subscribe(after: number | null, listener: JournalListener): () => void {
    let cursor = after ?? this.lastId();
    try {
      for (;;) {
        const rows = this.events.after(WEB_CONVERSATION_ID, cursor, REPLAY_PAGE);
        for (const row of rows) {
          const event = this.fromRow(row);
          if (event) listener(event);
        }
        const lastRow = rows.at(-1);
        if (lastRow === undefined || rows.length < REPLAY_PAGE) break;
        cursor = lastRow.seq;
      }
      const running = this.snapshotSource();
      if (running) {
        listener(
          chatEventSchema.parse({
            id: this.lastId(),
            at: this.clock.now(),
            conversationId: WEB_CONVERSATION_ID,
            type: ChatEventType.AssistantSnapshot,
            turnId: running.turnId,
            text: running.text,
          }),
        );
      }
    } catch (error) {
      this.logger.warn({ err: errorText(error) }, "chat stream replay failed; the client was dropped");
      return () => undefined;
    }
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Number of clients following the journal. */
  get subscribers(): number {
    return this.listeners.size;
  }

  /** Deletes the events older than the retention (the newest one always stays, so the numbering never goes back). */
  prune(now: number = this.clock.now()): number {
    return this.events.prune(now - CHAT_STREAM.journalRetentionDays * DAY_MS);
  }

  private fromRow(row: JournalEntry): ChatEvent | null {
    const payload = typeof row.payload === "object" && row.payload !== null ? row.payload : {};
    const parsed = chatEventSchema.safeParse({
      ...payload,
      id: row.seq,
      at: row.at,
      conversationId: WEB_CONVERSATION_ID,
      type: row.type,
    });
    if (parsed.success) return parsed.data;
    // An event written by another version that this one cannot read: the client misses it, the stream goes on.
    this.logger.warn({ seq: row.seq, type: row.type }, "journal row skipped: it does not match the contract");
    return null;
  }

  private fanOut(line: ChatStreamLine): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(line);
      } catch (error) {
        this.listeners.delete(listener);
        this.logger.warn({ err: errorText(error) }, "chat stream listener dropped");
      }
    }
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
