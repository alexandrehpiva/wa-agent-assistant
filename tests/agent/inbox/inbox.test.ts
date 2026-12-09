import { describe, expect, it } from "vitest";
import { DefaultTriggerPolicy, InboxWatcher, LoopGuard, SqliteAgentStore } from "../../../src/agent/index.js";
import type { InboundEvent } from "../../../src/core/agent-ports.js";
import type { Message } from "../../../src/core/types.js";
import { FakeClock } from "../../helpers/fake-clock.js";
import { candidate, flush, logger, SELF_JID } from "../pipeline/helpers.js";

const NOW = 1_800_000_000_000;

function policyFixture(over: { paused?: boolean; enabled?: boolean; audio?: boolean } = {}) {
  const clock = new FakeClock();
  const store = new SqliteAgentStore({ path: ":memory:", clock });
  const guard = new LoopGuard({
    selfJid: () => SELF_JID,
    ledger: store.ledger,
    replyPrefix: () => "🤖 ",
    maxRequestAgeMs: () => 300_000,
    isKnown: (chat, id) => store.inbox.has(chat, id),
  });
  const policy = new DefaultTriggerPolicy({
    guard,
    isEnabled: () => over.enabled ?? true,
    isPaused: () => over.paused ?? false,
    acceptKinds: () => ["text", "voice", "audio", "image", "document"],
    audio: { enabled: () => over.audio ?? true, maxBytes: () => 1000, maxSeconds: () => 60 },
  });
  return { store, policy, guard };
}

describe("LoopGuard and TriggerPolicy decisions", () => {
  it("given a fresh owner text, when decided, then it triggers with origin text", () => {
    const { policy } = policyFixture();

    expect(policy.decide(candidate(), NOW)).toEqual({ trigger: true, origin: "text" });
  });

  it("given every ignore case, when decided, then each has its stable reason", () => {
    const { policy, store } = policyFixture();
    store.ledger.register({ messageId: "OWN", chatJid: SELF_JID, purpose: "reply", runId: null });
    store.inbox.begin({
      messageId: "KNOWN",
      chatJid: SELF_JID,
      seq: 1,
      source: "phone",
      kind: "text",
      msgTimestamp: NOW,
      receivedAt: NOW,
      status: "done",
      reason: null,
      runId: null,
      textLen: 1,
    });
    const cases: [string, ReturnType<typeof candidate>][] = [
      ["not_from_me", candidate({ fromMe: false })],
      ["not_self_chat", candidate({ chatJid: "other@s.whatsapp.net" })],
      ["own_reply", candidate({ messageId: "OWN" })],
      ["signature_prefix", candidate({ text: "  🤖 hi" })],
      ["forwarded", candidate({ forwarded: true })],
      ["duplicate", candidate({ messageId: "KNOWN" })],
      ["stale", candidate({ timestamp: NOW - 301_000 })],
      ["empty", candidate({ text: "   " })],
      ["unsupported_kind", candidate({ kind: "sticker", text: null })],
    ];

    for (const [reason, c] of cases) {
      expect(policy.decide(c, NOW), reason).toEqual({ trigger: false, reason });
    }
  });

  it("given a message exactly at the age limit, when decided, then it still triggers; one second older is stale", () => {
    const { policy } = policyFixture();

    expect(policy.decide(candidate({ timestamp: NOW - 300_000 }), NOW).trigger).toBe(true);
    expect(policy.decide(candidate({ timestamp: NOW - 301_000 }), NOW)).toEqual({
      trigger: false,
      reason: "stale",
    });
  });

  it("given the ledger and the prefix both match, when decided, then the ledger reason wins (primary layer)", () => {
    const { policy, store } = policyFixture();
    store.ledger.register({ messageId: "BOTH", chatJid: SELF_JID, purpose: "notice", runId: null });

    expect(policy.decide(candidate({ messageId: "BOTH", text: "🤖 x" }), NOW)).toEqual({
      trigger: false,
      reason: "own_reply",
    });
  });

  it("given a paused or disabled assistant, when decided, then the reasons are paused and disabled but the guard still passes", () => {
    expect(policyFixture({ paused: true }).policy.decide(candidate(), NOW)).toEqual({
      trigger: false,
      reason: "paused",
    });
    expect(policyFixture({ enabled: false }).policy.decide(candidate(), NOW)).toEqual({
      trigger: false,
      reason: "disabled",
    });
    expect(policyFixture({ paused: true }).policy.guard(candidate(), NOW)).toBeNull();
  });

  it("given voice notes, when decided, then size and duration caps apply and audio can be disabled", () => {
    const media = (sizeBytes: number | null, durationSeconds: number | null) => ({
      mimetype: "audio/ogg",
      fileName: null,
      sizeBytes,
      durationSeconds,
      localPath: null,
    });
    const { policy } = policyFixture();

    expect(policy.decide(candidate({ kind: "voice", text: null, media: media(500, 30) }), NOW)).toEqual({
      trigger: true,
      origin: "voice",
    });
    expect(policy.decide(candidate({ kind: "audio", text: null, media: media(500, 30) }), NOW)).toEqual({
      trigger: true,
      origin: "voice",
    });
    expect(policy.decide(candidate({ kind: "voice", text: null, media: media(5000, 30) }), NOW)).toEqual({
      trigger: false,
      reason: "too_large",
    });
    expect(policy.decide(candidate({ kind: "voice", text: null, media: media(500, 61) }), NOW)).toEqual({
      trigger: false,
      reason: "too_large",
    });
    expect(
      policyFixture({ audio: false }).policy.decide(candidate({ kind: "voice", text: null }), NOW),
    ).toEqual({
      trigger: false,
      reason: "unsupported_kind",
    });
  });
});

// ---- watcher --------------------------------------------------------------------------------

function message(over: Partial<Message> & { seq: number; id: string }): Message {
  return {
    chatJid: SELF_JID,
    senderJid: SELF_JID,
    senderName: null,
    fromMe: true,
    timestamp: NOW - 1000,
    kind: "text",
    text: "hello",
    quotedMessageId: null,
    forwarded: false,
    media: null,
    starred: false,
    edited: false,
    deleted: false,
    reactions: {},
    ...over,
  };
}

function watcherFixture(stored: Message[]) {
  const clock = new FakeClock(NOW);
  const store = new SqliteAgentStore({ path: ":memory:", clock });
  const listeners = new Set<(e: InboundEvent) => void>();
  const ingested: string[] = [];
  const cursorAtIngest: Record<string, number> = {};
  const digests: { count: number; age: number }[] = [];
  const jid = { value: SELF_JID as string | null };
  const queries: unknown[] = [];
  const host = {
    selfJid: () => jid.value,
    onInbound: (l: (e: InboundEvent) => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    getNewMessages: async (input?: { sinceSeq?: number; limit?: number }) => {
      queries.push(input);
      const latest = Math.max(0, ...stored.map((m) => m.seq));
      if (input?.sinceSeq === undefined) return { items: [], cursor: latest };
      const items = stored.filter((m) => m.seq > (input.sinceSeq ?? 0)).slice(0, input.limit ?? 50);
      return { items, cursor: items.length < (input.limit ?? 50) ? latest : (items.at(-1)?.seq ?? 0) };
    },
  };
  const pipeline = {
    ingest: (c: ReturnType<typeof candidate>) => {
      ingested.push(c.messageId);
      cursorAtIngest[c.messageId] = store.inbox.cursor();
      const stale = NOW - c.timestamp > 300_000;
      return {
        decision: stale
          ? ({ trigger: false, reason: "stale" } as const)
          : ({ trigger: true, origin: "text" } as const),
        done: Promise.resolve(),
      };
    },
    digestStale: async (count: number, age: number) => {
      digests.push({ count, age });
    },
  };
  const watcher = new InboxWatcher({
    host: host as never,
    pipeline: pipeline as never,
    store,
    clock,
    logger,
    maxRequestAgeMs: () => 300_000,
  });
  return { watcher, store, listeners, ingested, cursorAtIngest, digests, jid, queries, clock };
}

describe("InboxWatcher", () => {
  it("given a first activation with old messages in the store, when started, then the cursor jumps to the latest and nothing is replayed", async () => {
    const fx = watcherFixture([message({ id: "A", seq: 5 }), message({ id: "B", seq: 9 })]);

    await fx.watcher.start();

    expect(fx.store.inbox.cursor()).toBe(9);
    expect(fx.ingested).toEqual([]);
    expect(fx.digests).toEqual([]);
  });

  it("given 3 stale messages while the daemon was down, when it boots, then exactly one digest is sent", async () => {
    const old = NOW - 2 * 60 * 60 * 1000;
    const fx = watcherFixture([
      message({ id: "A", seq: 6, timestamp: old }),
      message({ id: "B", seq: 7, timestamp: old + 1000 }),
      message({ id: "C", seq: 8, timestamp: old + 2000 }),
    ]);
    fx.store.inbox.setCursor(5);

    await fx.watcher.start();

    expect(fx.ingested).toEqual(["A", "B", "C"]);
    expect(fx.digests).toHaveLength(1);
    expect(fx.digests[0]?.count).toBe(3);
    expect(fx.digests[0]?.age).toBeGreaterThanOrEqual(2 * 60 * 60 * 1000 - 3000);
    expect(fx.store.inbox.cursor()).toBe(8);
  });

  it("given a fresh message received during downtime, when it boots, then it is ingested (intended) and no digest is sent", async () => {
    const fx = watcherFixture([message({ id: "FRESH", seq: 6, timestamp: NOW - 20_000 })]);
    fx.store.inbox.setCursor(5);

    await fx.watcher.start();

    expect(fx.ingested).toEqual(["FRESH"]);
    expect(fx.digests).toEqual([]);
  });

  it("given more messages than a page, when catching up, then it pages until the cursor reaches the end", async () => {
    const stored = Array.from({ length: 120 }, (_, i) => message({ id: `M${i}`, seq: i + 2 }));
    const fx = watcherFixture(stored);
    fx.store.inbox.setCursor(1);

    await fx.watcher.start();

    expect(fx.ingested).toHaveLength(120);
    expect(fx.store.inbox.cursor()).toBe(121);
  });

  it("given a live event, when it arrives, then it is ingested in order; other chats are not, and the cursor still advances", async () => {
    const fx = watcherFixture([]);
    fx.store.inbox.setCursor(1);
    await fx.watcher.start();
    const emit = (m: Message, history = false) => {
      for (const l of fx.listeners) l({ message: m, history, receivedAt: NOW });
    };

    emit(message({ id: "L1", seq: 10 }));
    emit(message({ id: "OTHER", seq: 11, chatJid: "other@s.whatsapp.net" }));
    emit(message({ id: "L2", seq: 12 }));
    await fx.watcher.flush();

    expect(fx.ingested).toEqual(["L1", "L2"]);
    expect(fx.store.inbox.cursor()).toBeGreaterThanOrEqual(11);
  });

  it("given an owner message queued before another chat's event, when both arrive together, then the cursor only advances after the owner message is ingested", async () => {
    const fx = watcherFixture([]);
    fx.store.inbox.setCursor(1);
    await fx.watcher.start();
    const emit = (m: Message) => {
      for (const l of fx.listeners) l({ message: m, history: false, receivedAt: NOW });
    };

    emit(message({ id: "L1", seq: 10 }));
    emit(message({ id: "OTHER", seq: 11, chatJid: "other@s.whatsapp.net" }));
    await fx.watcher.flush();

    expect(fx.cursorAtIngest.L1).toBe(1);
    expect(fx.store.inbox.cursor()).toBe(11);
  });

  it("given an old history-sync message (re-link), when it arrives, then it is dropped without a row or digest", async () => {
    const fx = watcherFixture([]);
    fx.store.inbox.setCursor(1);
    await fx.watcher.start();

    for (const l of fx.listeners) {
      l({
        message: message({ id: "H", seq: 20, timestamp: NOW - 3_600_000 }),
        history: true,
        receivedAt: NOW,
      });
    }
    await fx.watcher.flush();

    expect(fx.ingested).toEqual([]);
    expect(fx.digests).toEqual([]);
  });

  it("given a fresh offline-append message flagged history, when it arrives, then it is still processed", async () => {
    const fx = watcherFixture([]);
    fx.store.inbox.setCursor(1);
    await fx.watcher.start();

    for (const l of fx.listeners) {
      l({
        message: message({ id: "APPENDED", seq: 21, timestamp: NOW - 10_000 }),
        history: true,
        receivedAt: NOW,
      });
    }
    await fx.watcher.flush();

    expect(fx.ingested).toEqual(["APPENDED"]);
  });

  it("given the account is not connected at start, when the first live event arrives, then the missed catch-up runs first", async () => {
    const fx = watcherFixture([
      message({ id: "MISSED", seq: 6, timestamp: NOW - 5000 }),
      message({ id: "LIVE", seq: 7 }),
    ]);
    fx.store.inbox.setCursor(5);
    fx.jid.value = null;
    await fx.watcher.start();
    expect(fx.ingested).toEqual([]);

    fx.jid.value = SELF_JID;
    for (const l of fx.listeners)
      l({ message: message({ id: "LIVE", seq: 7 }), history: false, receivedAt: NOW });
    await fx.watcher.flush();
    await flush();

    expect(fx.ingested).toEqual(["MISSED", "LIVE", "LIVE"]);
  });

  it("given the watcher is stopped, when an event arrives, then nothing happens", async () => {
    const fx = watcherFixture([]);
    fx.store.inbox.setCursor(1);
    await fx.watcher.start();

    fx.watcher.stop();

    expect(fx.listeners.size).toBe(0);
  });
});
