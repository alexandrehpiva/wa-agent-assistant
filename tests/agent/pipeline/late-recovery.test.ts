import { describe, expect, it } from "vitest";
import {
  InboxWatcher,
  LATE_MAX_MESSAGES,
  LATE_QUIET_WINDOW_MS,
  LateCards,
  LateChoice,
  LateMessages,
  LateSkipReason,
} from "../../../src/agent/inbox/index.js";
import { LATE_RECOVERY_NOTE } from "../../../src/agent/prompt.js";
import type { InboundCandidate, InboundEvent } from "../../../src/core/agent-ports.js";
import type { Message } from "../../../src/core/types.js";
import { isLoneCode } from "../../../src/secrets/secret-screen.js";
import { candidate, createHarness, flush, type Harness, logger, SELF_JID } from "./helpers.js";

const HOUR = 3_600_000;

/** Stored message equivalent to a candidate (what the database returns to `getMessageContext`). */
function stored(c: InboundCandidate): Message {
  return {
    id: c.messageId,
    chatJid: c.chatJid,
    seq: c.seq,
    senderJid: SELF_JID,
    senderName: null,
    fromMe: c.fromMe,
    timestamp: c.timestamp,
    kind: c.kind,
    text: c.text,
    quotedMessageId: c.quotedMessageId,
    forwarded: c.forwarded,
    media: c.media,
    starred: false,
    edited: false,
    deleted: false,
    reactions: {},
  };
}

function rig(options: Parameters<typeof createHarness>[0] = {}) {
  return createHarness({
    ...options,
    deps: { ownerIntents: { match: () => null, isLoneCode }, ...options.deps },
  });
}

/** The owner sent requests while the daemon was down: each arrives old and becomes `skipped_stale`. */
async function arriveLate(h: Harness, over: Partial<InboundCandidate>[]): Promise<InboundCandidate[]> {
  const now = h.clock.now();
  const made = over.map((o, i) =>
    candidate({ timestamp: now - 2 * HOUR + i * 60_000, receivedAt: now, ...o }, now),
  );
  for (const c of made) {
    h.messages.set(c.messageId, stored(c));
    const out = h.pipeline.ingest(c);
    expect(out.decision).toEqual({ trigger: false, reason: "stale" });
  }
  await flush();
  return made;
}

async function recover(h: Harness, request: Parameters<Harness["pipeline"]["recoverLate"]>[0] = {}) {
  const report = await h.pipeline.recoverLate(request);
  await h.drain();
  await h.pipeline.idle();
  return report;
}

// The owner does not want to resend what he sent while the assistant was offline.
describe("late owner messages: recovery turn", () => {
  it("Given 3 requests sent while the daemon was down, When the recovery runs, Then ONE turn carries all of them marked late with local time and the run is late_recovery", async () => {
    const h = rig();
    const late = await arriveLate(h, [
      { text: "manda pra sessão A" },
      { text: "agenda X" },
      { text: "e a Y" },
    ]);
    h.runner.enqueue({ text: "Did A and X; not Y, because it is already past." });
    let triggerSeen: string | undefined;
    const original = h.runner.run.bind(h.runner);
    h.runner.run = (req) => {
      triggerSeen = h.pipeline.runContext(req.runId)?.trigger;
      return original(req);
    };

    const report = await recover(h);

    expect(report.ran).toBe(3);
    expect(h.runner.requests).toHaveLength(1);
    const prompt = h.runner.requests[0]?.prompt ?? "";
    expect(prompt.match(/<owner_request [^>]*arrived_late="true"/g)).toHaveLength(3);
    for (const c of late) expect(prompt).toContain(c.text as string);
    expect(prompt).toContain(LATE_RECOVERY_NOTE);
    expect(triggerSeen).toBe("late_recovery");
    expect(h.store.runs.list(1)[0]?.triggerKind).toBe("late_recovery");
    expect(h.reply.texts()).toEqual(["Did A and X; not Y, because it is already past."]);
    for (const c of late) expect(h.store.inbox.get(SELF_JID, c.messageId)?.status).toBe("done");
  });

  it("Given the same late messages, When the recovery already ran, Then a second one finds nothing to do", async () => {
    const h = rig();
    await arriveLate(h, [{ text: "uma coisa" }]);
    await recover(h);

    const again = await recover(h);

    expect(again).toEqual({ ran: 0, skipped: [] });
    expect(h.runner.requests).toHaveLength(1);
  });

  it("Given a loose security code among the late messages, When the recovery runs, Then it is never executed nor shown and appears only as not executed", async () => {
    const h = rig();
    const [, code] = await arriveLate(h, [{ text: "faz a coisa" }, { text: "739 104" }]);

    const report = await recover(h);

    expect(report.skipped.map((s) => s.reason)).toEqual([LateSkipReason.LoneCode]);
    const prompt = h.runner.requests[0]?.prompt ?? "";
    expect(prompt).not.toContain("739");
    const shown = h.reply.texts().join("\n");
    expect(shown).not.toContain("739");
    expect(shown).toContain("I did not run it because it was a lone security code");
    expect(h.store.inbox.get(SELF_JID, code?.messageId ?? "")?.status).toBe("done");
    expect(h.store.inbox.get(SELF_JID, code?.messageId ?? "")?.reason).toBe("command_handled");
  });

  it("Given a late answer to a card the daemon sent and a bare option digit, When the recovery runs, Then neither is executed", async () => {
    const h = rig();
    h.store.ledger.register({ messageId: "CARD1", chatJid: SELF_JID, purpose: "notice", runId: null });
    await arriveLate(h, [
      { text: "pode sim", quotedMessageId: "CARD1" },
      { text: "2" },
      { text: "o pedido de verdade" },
    ]);

    const report = await recover(h);

    expect(report.skipped.map((s) => s.reason)).toEqual([LateSkipReason.CardReply, LateSkipReason.CardReply]);
    expect(report.ran).toBe(1);
    const prompt = h.runner.requests[0]?.prompt ?? "";
    expect(prompt).toContain("o pedido de verdade");
    expect(prompt).not.toContain("pode sim");
    expect(h.reply.texts().join("\n")).toContain(
      "I did not run it because it was a reply to a card or request of mine that has expired",
    );
  });

  it("Given a late slash command and a late approval reply, When the recovery runs, Then they are not executed", async () => {
    const h = rig();
    await arriveLate(h, [{ text: "/pause" }, { text: "yes A7K2" }, { text: "pedido normal" }]);

    const report = await recover(h);

    expect(report.skipped.map((s) => s.reason)).toEqual([LateSkipReason.Command, LateSkipReason.CardReply]);
    expect(h.store.state.get().paused).toBe(false);
    expect(h.approvals.calls).toEqual([]);
  });

  it("Given a reply quoting an earlier assistant answer, When the recovery runs, Then it still runs (only daemon cards and notices are excluded)", async () => {
    const h = rig();
    h.store.ledger.register({ messageId: "ANS1", chatJid: SELF_JID, purpose: "reply", runId: null });
    await arriveLate(h, [{ text: "e a segunda?", quotedMessageId: "ANS1" }]);

    const report = await recover(h);

    expect(report.ran).toBe(1);
  });

  it("Given 12 recent late messages and one older than 24 h, When the recovery runs, Then the 10 most recent run and the rest are only listed", async () => {
    const h = rig();
    const now = h.clock.now();
    const batch = await arriveLate(h, [
      { text: "velha demais", timestamp: now - 30 * HOUR },
      ...Array.from({ length: 12 }, (_, i) => ({
        text: `pedido ${i + 1} fim`,
        timestamp: now - 3 * HOUR + i * 60_000,
      })),
    ]);

    const report = await recover(h);

    expect(report.ran).toBe(LATE_MAX_MESSAGES);
    expect(report.skipped.map((s) => s.reason).sort()).toEqual(
      [LateSkipReason.OverLimit, LateSkipReason.OverLimit, LateSkipReason.TooOld].sort(),
    );
    const prompt = h.runner.requests[0]?.prompt ?? "";
    expect(prompt).toContain("pedido 12 fim");
    expect(prompt).not.toContain("pedido 2 fim");
    expect(prompt).not.toContain("velha demais");
    expect(h.store.inbox.get(SELF_JID, batch[0]?.messageId ?? "")?.status).toBe("skipped_stale");
    expect(h.reply.texts().join("\n")).toContain("I did not run it because it is more than 24 hours old");
  });

  it("Given the assistant is paused, When the recovery runs, Then nothing runs, the messages stay stored and the notice does not ask to resend", async () => {
    const h = rig();
    await arriveLate(h, [{ text: "algo" }]);
    h.pipeline.pause("test");

    const report = await recover(h);

    expect(report.ran).toBe(0);
    expect(h.runner.requests).toHaveLength(0);
    const notice = h.reply.texts().join("\n");
    expect(notice).toContain("I deleted nothing");
    expect(notice).not.toContain("Send again");
    expect(h.store.inbox.latestByStatus(["skipped_stale"], 5)).toHaveLength(1);
  });

  it("Given the first reply of the recovery fails to send, When 30 s pass, Then it is sent again from the startup notice queue", async () => {
    const h = rig();
    await arriveLate(h, [{ text: "algo" }]);
    h.runner.enqueue({ text: "recovery reply" });
    h.reply.failNext = true;

    await h.pipeline.recoverLate({});
    await h.drain();
    await h.pipeline.idle();
    expect(h.reply.sent).toHaveLength(0);
    h.clock.advance(30_000);
    await flush();

    expect(h.reply.texts()).toEqual(["recovery reply"]);
  });

  it("Given a forwarded message, When it is classified, Then it is never a late request", () => {
    const h = rig();
    const now = h.clock.now();
    const forwarded = candidate({ forwarded: true, timestamp: now - HOUR }, now);

    const { runnable, skipped } = h.pipeline.classifyLate([forwarded], now);

    expect(runnable).toEqual([]);
    expect(skipped[0]?.reason).toBe(LateSkipReason.NotOwnerRequest);
  });
});

describe("late owner messages: assistant.lateMessages = ask", () => {
  it("Given ask mode, When the offer runs, Then it lists the messages with local time, opens the card and runs nothing", async () => {
    const cards = new LateCards(() => 1_800_000_000_000);
    const h = rig({ deps: { lateCards: cards } });
    const late = await arriveLate(h, [{ text: "primeiro pedido" }, { text: "segundo pedido" }]);

    const report = await h.pipeline.offerLate({});
    await flush();

    expect(report.ran).toBe(0);
    expect(h.runner.requests).toHaveLength(0);
    const text = h.reply.texts().join("\n");
    expect(text).toContain("primeiro pedido");
    expect(text).toContain("segundo pedido");
    expect(text).toContain("Reply 1 to run all of them, 2 to choose which ones, 3 to discard them.");
    expect(cards.card()?.options).toBe(3);
    const picked = cards.takeDigit("1");
    expect(picked?.choice).toBe(LateChoice.RunAll);
    expect(picked?.ids).toEqual(late.map((c) => c.messageId));
  });

  it("Given the card, When the owner answers 1, Then the recovery runs on exactly those messages", async () => {
    const cards = new LateCards(() => 1_800_000_000_000);
    const h = rig({ deps: { lateCards: cards } });
    await arriveLate(h, [{ text: "executa isto" }]);
    await h.pipeline.offerLate({});
    const picked = cards.takeDigit("1");

    await recover(h, { ids: picked?.ids ?? [] });

    expect(h.runner.requests).toHaveLength(1);
    expect(h.runner.requests[0]?.prompt).toContain("executa isto");
  });

  it("Given the card, When the owner answers 2, Then a choose turn lists and asks, with no action", async () => {
    const cards = new LateCards(() => 1_800_000_000_000);
    const h = rig({ deps: { lateCards: cards } });
    await arriveLate(h, [{ text: "talvez isto" }]);
    await h.pipeline.offerLate({});
    const picked = cards.takeDigit("2");

    await recover(h, { ids: picked?.ids ?? [], choose: true });

    const prompt = h.runner.requests[0]?.prompt ?? "";
    expect(prompt).toContain("CHOOSE TURN");
    expect(prompt).not.toContain("RECOVERY TURN");
  });

  it("Given the card, When the owner answers 3, Then the messages are discarded and never offered or relayed again", async () => {
    const cards = new LateCards(() => 1_800_000_000_000);
    const h = rig({ deps: { lateCards: cards } });
    const late = await arriveLate(h, [{ text: "esquece isto" }]);
    await h.pipeline.offerLate({});
    const picked = cards.takeDigit("3");

    const count = h.pipeline.discardLate(picked?.ids ?? []);

    expect(count).toBe(1);
    expect(h.store.inbox.get(SELF_JID, late[0]?.messageId ?? "")?.status).toBe("skipped_policy");
    expect(await h.pipeline.loadLateCandidates()).toEqual([]);
  });

  it("Given a card of 13 hours ago, When the owner answers, Then it is closed", () => {
    let now = 1_800_000_000_000;
    const cards = new LateCards(() => now);
    cards.open(["A"]);
    now += 13 * HOUR;

    expect(cards.takeDigit("1")).toBeNull();
  });
});

// End to end with the real watcher, single count and pipeline (only WhatsApp and the model are fake).
describe("late owner messages: end to end", () => {
  function wire(h: Harness, backlog: Message[]) {
    const listeners = new Set<(e: InboundEvent) => void>();
    const late = new LateMessages({
      clock: h.clock,
      logger: { warn: () => undefined, error: () => undefined },
      mode: () => h.config.lateMessages,
      pipeline: h.pipeline,
    });
    const watcher = new InboxWatcher({
      host: {
        selfJid: () => SELF_JID,
        onInbound: (l: (e: InboundEvent) => void) => {
          listeners.add(l);
          return () => listeners.delete(l);
        },
        getNewMessages: async (input?: { sinceSeq?: number }) => {
          const latest = Math.max(0, ...backlog.map((m) => m.seq));
          if (input?.sinceSeq === undefined) return { items: [], cursor: latest };
          return { items: backlog.filter((m) => m.seq > (input.sinceSeq ?? 0)), cursor: latest };
        },
      } as never,
      pipeline: h.pipeline,
      late,
      store: h.store,
      clock: h.clock,
      logger,
      maxRequestAgeMs: () => h.config.trigger.maxRequestAgeSec * 1000,
    });
    return { listeners, late, watcher };
  }

  it("Given a drop with a restart, When the daemon boots and the window ends, Then one recovery turn answers what the owner sent meanwhile", async () => {
    const h = rig();
    const now = h.clock.now();
    const backlog = [
      stored(candidate({ messageId: "OFF1", seq: 11, text: "pedido um", timestamp: now - 3 * HOUR }, now)),
      stored(candidate({ messageId: "OFF2", seq: 12, text: "pedido dois", timestamp: now - 2 * HOUR }, now)),
    ];
    for (const m of backlog) h.messages.set(m.id, m);
    h.store.inbox.setCursor(10);
    h.runner.enqueue({ text: "Did both." });
    const { watcher, late } = wire(h, backlog);

    await watcher.start();
    expect(h.runner.requests).toHaveLength(0);
    h.clock.advance(LATE_QUIET_WINDOW_MS + 1);
    await late.flush();
    await h.drain();
    await h.pipeline.idle();

    expect(h.runner.requests).toHaveLength(1);
    expect(h.runner.requests[0]?.prompt).toContain("pedido um");
    expect(h.runner.requests[0]?.prompt).toContain("pedido dois");
    expect(h.reply.texts()).toEqual(["Did both."]);
    expect(h.reply.texts().join("\n")).not.toContain("Send again");
  });

  it("Given a reconnection with no restart, When the backlog arrives live, Then the same single recovery turn runs", async () => {
    const h = rig();
    const now = h.clock.now();
    h.store.inbox.setCursor(10);
    const { watcher, listeners, late } = wire(h, []);
    await watcher.start();
    h.runner.enqueue({ text: "Handled the late ones." });
    const live = [
      stored(candidate({ messageId: "LIVE1", seq: 21, text: "ao vivo um", timestamp: now - 2 * HOUR }, now)),
      stored(candidate({ messageId: "LIVE2", seq: 22, text: "ao vivo dois", timestamp: now - HOUR }, now)),
    ];
    for (const m of live) {
      h.messages.set(m.id, m);
      for (const listener of listeners) listener({ message: m, history: false, receivedAt: now });
    }
    await flush();
    await watcher.flush();
    expect(h.runner.requests).toHaveLength(0);

    h.clock.advance(LATE_QUIET_WINDOW_MS + 1);
    await late.flush();
    await h.drain();
    await h.pipeline.idle();

    expect(h.runner.requests).toHaveLength(1);
    expect(h.runner.requests[0]?.prompt).toContain("ao vivo um");
    expect(h.runner.requests[0]?.prompt).toContain("ao vivo dois");
  });
});
