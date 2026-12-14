import { describe, expect, it } from "vitest";
import {
  buildOwnerMessagesBlock,
  checkOwnerMessage,
  type OwnerMessageSources,
} from "../../../src/agent/inbox/owner-messages.js";
import { CATCH_UP_MAX_MESSAGES } from "../../../src/agent/inbox/watcher.js";
import {
  InboxWatcher,
  LATE_QUIET_WINDOW_MS,
  LateMessages,
  SqliteAgentStore,
} from "../../../src/agent/index.js";
import type { InboundEvent, InboxRow } from "../../../src/core/agent-ports.js";
import type { Message } from "../../../src/core/types.js";
import { isOwnerRunTrigger } from "../../../src/daemon/assistant-parts.js";
import { LateMessagesMode, parseAssistantConfig } from "../../../src/policy/assistant-config-schema.js";
import { FakeClock } from "../../helpers/fake-clock.js";
import { flush, logger, SELF_JID } from "../pipeline/helpers.js";

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;

function message(over: Partial<Message> & { seq: number; id: string }): Message {
  return {
    chatJid: SELF_JID,
    senderJid: SELF_JID,
    senderName: null,
    fromMe: true,
    timestamp: NOW - 2 * HOUR,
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

function fakePipeline(paused = false) {
  const calls: { method: string; arg: unknown }[] = [];
  return {
    calls,
    pipeline: {
      isPaused: () => paused,
      recoverLate: async (arg: unknown) => {
        calls.push({ method: "recoverLate", arg });
        return { ran: 1, skipped: [] };
      },
      offerLate: async (arg: unknown) => {
        calls.push({ method: "offerLate", arg });
        return { ran: 0, skipped: [] };
      },
      digestStale: async (count: number, age: number) => {
        calls.push({ method: "digestStale", arg: { count, age } });
      },
    },
  };
}

function lateFixture(mode: LateMessagesMode = LateMessagesMode.Act, paused = false) {
  const clock = new FakeClock(NOW);
  const fake = fakePipeline(paused);
  const late = new LateMessages({ clock, logger, mode: () => mode, pipeline: fake.pipeline as never });
  return { clock, late, ...fake };
}

describe("LateMessages: one count, one recovery", () => {
  it("Given late messages from the startup sweep and from live events, When the quiet window ends, Then ONE recovery runs with every id", async () => {
    const fx = lateFixture();
    fx.late.note("A", NOW - 3 * HOUR);
    fx.late.note("B", NOW - 2 * HOUR);
    fx.clock.advance(LATE_QUIET_WINDOW_MS - 1);
    fx.late.note("C", NOW - HOUR);
    fx.clock.advance(LATE_QUIET_WINDOW_MS - 1);
    expect(fx.calls).toEqual([]);

    fx.clock.advance(2);
    await fx.late.flush();

    expect(fx.calls).toEqual([{ method: "recoverLate", arg: { ids: ["A", "B", "C"] } }]);
    expect(fx.late.count).toBe(0);
  });

  it("Given ask mode, When the window ends, Then only the offer runs", async () => {
    const fx = lateFixture(LateMessagesMode.Ask);
    fx.late.note("A", NOW - HOUR);

    fx.clock.advance(LATE_QUIET_WINDOW_MS + 1);
    await fx.late.flush();

    expect(fx.calls).toEqual([{ method: "offerLate", arg: { ids: ["A"] } }]);
  });

  it("Given the assistant is paused, When the window ends, Then only the stored-for-later notice goes out", async () => {
    const fx = lateFixture(LateMessagesMode.Act, true);
    fx.late.note("A", NOW - HOUR);

    fx.clock.advance(LATE_QUIET_WINDOW_MS + 1);
    await fx.late.flush();

    expect(fx.calls).toEqual([
      { method: "digestStale", arg: { count: 1, age: HOUR + LATE_QUIET_WINDOW_MS + 1 } },
    ]);
  });

  it("Given a continuous stream of late messages, When the max wait is reached, Then the recovery still runs", async () => {
    const fx = lateFixture();
    for (let i = 0; i < 20; i++) {
      fx.late.note(`M${i}`, NOW - HOUR);
      fx.clock.advance(LATE_QUIET_WINDOW_MS - 1_000);
    }
    await fx.late.flush();

    expect(fx.calls.some((c) => c.method === "recoverLate")).toBe(true);
  });
});

// ---- the watcher feeds the count on both paths ----------------------------------------

function watcherFixture(stored: Message[], withLate: boolean) {
  const clock = new FakeClock(NOW);
  const store = new SqliteAgentStore({ path: ":memory:", clock });
  const listeners = new Set<(e: InboundEvent) => void>();
  const noted: string[] = [];
  const digests: number[] = [];
  const announced: string[] = [];
  let settled = 0;
  const host = {
    selfJid: () => SELF_JID as string | null,
    onInbound: (l: (e: InboundEvent) => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    getNewMessages: async (input?: { sinceSeq?: number; limit?: number }) => {
      const latest = Math.max(0, ...stored.map((m) => m.seq));
      if (input?.sinceSeq === undefined) return { items: [], cursor: latest };
      const items = stored.filter((m) => m.seq > (input.sinceSeq ?? 0)).slice(0, input.limit ?? 50);
      return { items, cursor: items.length < (input.limit ?? 50) ? latest : (items.at(-1)?.seq ?? 0) };
    },
  };
  const pipeline = {
    ingest: (c: { timestamp: number }) => ({
      decision:
        NOW - c.timestamp > 300_000
          ? ({ trigger: false, reason: "stale" } as const)
          : ({ trigger: true, origin: "text" } as const),
      done: Promise.resolve(),
    }),
    digestStale: async (count: number) => {
      digests.push(count);
    },
    announceOwner: async (text: string) => {
      announced.push(text);
    },
  };
  const warnings: string[] = [];
  const watcher = new InboxWatcher({
    host: host as never,
    pipeline: pipeline as never,
    ...(withLate
      ? {
          late: {
            note: (id: string) => {
              noted.push(id);
            },
            settle: () => {
              settled += 1;
            },
          },
        }
      : {}),
    store,
    clock,
    logger: { ...logger, warn: ((obj: { event?: string }) => warnings.push(obj.event ?? "")) as never },
    maxRequestAgeMs: () => 300_000,
  });
  return { watcher, store, listeners, noted, digests, announced, warnings, settled: () => settled };
}

describe("InboxWatcher with the late-message count", () => {
  it("Given the daemon was down and restarted, When the startup sweep ends, Then each old message is counted once and the sweep is settled (no old-style digest)", async () => {
    const fx = watcherFixture([message({ id: "A", seq: 6 }), message({ id: "B", seq: 7 })], true);
    fx.store.inbox.setCursor(5);

    await fx.watcher.start();

    expect(fx.noted).toEqual(["A", "B"]);
    expect(fx.settled()).toBe(1);
    expect(fx.digests).toEqual([]);
  });

  it("Given the connection came back with no restart, When old messages arrive live, Then they are counted instead of silently dropped", async () => {
    const fx = watcherFixture([], true);
    fx.store.inbox.setCursor(1);
    await fx.watcher.start();

    for (const listener of fx.listeners)
      listener({ message: message({ id: "LIVE1", seq: 9 }), history: false, receivedAt: NOW });
    await flush();
    await fx.watcher.flush();

    expect(fx.noted).toEqual(["LIVE1"]);
  });

  it("Given no coordinator is wired, When the sweep finds old messages, Then the old digest still goes out", async () => {
    const fx = watcherFixture([message({ id: "A", seq: 6 })], false);
    fx.store.inbox.setCursor(5);

    await fx.watcher.start();

    expect(fx.digests).toEqual([1]);
  });

  it("Given more messages than the sweep limit, When the sweep stops, Then it logs and warns the owner", async () => {
    const many = Array.from({ length: CATCH_UP_MAX_MESSAGES + 10 }, (_, i) =>
      message({ id: `M${i}`, seq: i + 2, timestamp: NOW - 1000 }),
    );
    const fx = watcherFixture(many, true);
    fx.store.inbox.setCursor(1);

    await fx.watcher.start();

    expect(fx.warnings).toContain("catch_up_limit");
    expect(fx.announced).toHaveLength(1);
    expect(fx.announced[0]).toContain(String(CATCH_UP_MAX_MESSAGES));
  });
});

// ---- owner trigger and configuration ---------------------------------------------------

function sources(row: InboxRow, msg: Message): OwnerMessageSources {
  return {
    selfJid: SELF_JID,
    now: NOW,
    maxAgeMs: 24 * HOUR,
    message: () => msg,
    inboxRow: () => row,
    sentByDaemon: () => false,
    voiceText: () => null,
  };
}

function row(status: InboxRow["status"]): InboxRow {
  return {
    messageId: "L1",
    chatJid: SELF_JID,
    seq: 3,
    source: "phone",
    kind: "text",
    msgTimestamp: NOW - 2 * HOUR,
    receivedAt: NOW - 10 * 60_000,
    status,
    reason: status === "skipped_stale" ? "stale" : null,
    runId: null,
    textLen: 5,
  };
}

describe("owner_messages block marks late messages", () => {
  it("Given a skipped_stale owner message, When the block is built, Then it says it was NOT PROCESSED and how late it arrived", () => {
    const msg = message({ id: "L1", seq: 3 });
    const check = checkOwnerMessage("L1", sources(row("skipped_stale"), msg));
    if (!check.ok) throw new Error("expected ok");

    const block = buildOwnerMessagesBlock([check], NOW) ?? "";

    expect(check.lateMin).toBe(110);
    expect(block).toContain("NOT PROCESSED");
    expect(block).toContain("110 min late");
  });

  it("Given a processed owner message, When the block is built, Then there is no late mark", () => {
    const msg = message({ id: "L1", seq: 3, timestamp: NOW - 1000 });
    const check = checkOwnerMessage("L1", sources(row("done"), msg));
    if (!check.ok) throw new Error("expected ok");

    expect(buildOwnerMessagesBlock([check], NOW)).not.toContain("NOT PROCESSED");
  });
});

describe("who may relay the owner's words to a session", () => {
  it("Given a phone request or a late recovery turn, When relay is checked, Then it is allowed", () => {
    expect(isOwnerRunTrigger("phone")).toBe(true);
    expect(isOwnerRunTrigger("late_recovery")).toBe(true);
  });

  it("Given a panel chat turn made only of text the owner typed, When relay is checked, Then it is allowed", () => {
    expect(isOwnerRunTrigger("web_owner")).toBe(true);
  });

  it("Given a panel chat turn with an attachment, a recording or a pending item (plain web), When relay is checked, Then it is still refused", () => {
    expect(isOwnerRunTrigger("web")).toBe(false);
  });

  it.each([
    "notify_wake",
    "watch_fire",
    "group_reply",
    "card_reply",
    "transcript_fix",
    "revival",
    "simulated",
  ] as const)("Given a %s run, When relay is checked, Then it is still refused", (trigger) => {
    expect(isOwnerRunTrigger(trigger)).toBe(false);
  });
});

describe("assistant.lateMessages config", () => {
  it("Given no setting, When parsed, Then it acts by default", () => {
    expect(parseAssistantConfig({ enabled: true }).lateMessages).toBe(LateMessagesMode.Act);
  });

  it("Given ask, When parsed, Then it is accepted; an unknown value is rejected", () => {
    expect(parseAssistantConfig({ enabled: true, lateMessages: "ask" }).lateMessages).toBe(
      LateMessagesMode.Ask,
    );
    expect(() => parseAssistantConfig({ enabled: true, lateMessages: "maybe" })).toThrow();
  });
});
