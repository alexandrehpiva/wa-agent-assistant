/**
 * Watch test pieces: an in-memory database with the tables, a fake message host (live events and cursor sweep)
 * and a ready job. No engine mocks: what runs is the real code on a real SQLite.
 */
import { DatabaseSync } from "node:sqlite";
import type { InboundEvent, InboundListener } from "../../src/core/agent-ports.js";
import type { NewMessagesInput, NewMessagesResult } from "../../src/core/api.js";
import type { Message } from "../../src/core/types.js";
import { SqliteWatchStore } from "../../src/watch/store.js";
import { DEFAULT_CONTEXT, WATCH_DEFAULTS, type WatchSpec } from "../../src/watch/types.js";
import type { FakeClock } from "../helpers/fake-clock.js";

export const SELF = "5511900000000@s.whatsapp.net";
export const VINI = "5511987651234@s.whatsapp.net";
export const ELAINE = "5521912344321@s.whatsapp.net";
export const GROUP = "120363000000000001@g.us";

export class FakeMessageHost {
  readonly messages: Message[] = [];
  private listeners: InboundListener[] = [];
  private seq = 100;
  connected = true;

  constructor(private readonly clock: FakeClock) {}

  selfJid(): string | null {
    return this.connected ? SELF : null;
  }

  onInbound(listener: InboundListener): () => void {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== listener);
    };
  }

  /** Stores the message (like the daemon) and, if `live`, notifies the listeners. */
  push(over: Partial<Message> & { chatJid: string }, live = true): Message {
    this.seq += 1;
    const message: Message = {
      id: `M${this.seq}`,
      senderJid: over.fromMe ? SELF : over.chatJid,
      senderName: null,
      fromMe: false,
      timestamp: this.clock.now(),
      kind: "text",
      text: "test content",
      quotedMessageId: null,
      forwarded: false,
      media: null,
      starred: false,
      edited: false,
      deleted: false,
      reactions: {},
      ...over,
      seq: this.seq,
    };
    this.messages.push(message);
    if (live) {
      const event: InboundEvent = { message, history: false, receivedAt: this.clock.now() };
      for (const l of this.listeners) l(event);
    }
    return message;
  }

  /** Who the owner is (mention by "@number" and by name). */
  owner(): { ids: string[]; names: string[] } {
    return { ids: ["5511900000000", "88001122334455"], names: ["Alice"] };
  }

  async isOwnMessage(chatJid: string, id: string): Promise<boolean> {
    return this.messages.some((m) => m.chatJid === chatJid && m.id === id && m.fromMe);
  }

  async digestRange(chatJid: string, since: number, until: number) {
    const inRange = this.messages.filter(
      (m) => m.chatJid === chatJid && !m.fromMe && m.timestamp > since && m.timestamp <= until,
    );
    const first = inRange[0];
    const last = inRange.at(-1);
    if (!first || !last) return null;
    return {
      firstSeq: first.seq,
      lastSeq: last.seq,
      count: inRange.length,
      firstAt: first.timestamp,
      lastAt: last.timestamp,
    };
  }

  async getNewMessages(input: NewMessagesInput = {}): Promise<NewMessagesResult> {
    const latest = this.messages.at(-1)?.seq ?? this.seq;
    if (input.sinceSeq === undefined) return { items: [], cursor: latest };
    const items = this.messages
      .filter((m) => m.seq > (input.sinceSeq as number))
      .filter((m) => input.includeFromMe || !m.fromMe)
      .slice(0, input.limit ?? 50);
    return { items, cursor: items.at(-1)?.seq ?? (input.sinceSeq as number) };
  }
}

export function watchDb(): { db: DatabaseSync; store: SqliteWatchStore } {
  const db = new DatabaseSync(":memory:");
  return { db, store: new SqliteWatchStore(db) };
}

export function spec(over: Partial<WatchSpec> = {}): WatchSpec {
  return {
    name: "Atlas",
    action: "notify",
    debounceSec: WATCH_DEFAULTS.debounceSec,
    ownerGraceSec: WATCH_DEFAULTS.ownerGraceSec,
    activeWindow: null,
    instructions: "",
    context: { ...DEFAULT_CONTEXT },
    maxPerHour: WATCH_DEFAULTS.maxPerHour,
    maxPerDay: WATCH_DEFAULTS.maxPerDay,
    targets: [
      { chatJid: VINI, label: "Vince", kind: "person" },
      { chatJid: GROUP, label: "Internal group", kind: "group", groupMode: "all" },
    ],
    ...over,
  };
}

export const quietLogger = { debug: () => undefined, warn: () => undefined, error: () => undefined };
