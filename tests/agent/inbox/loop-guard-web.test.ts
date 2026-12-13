import { describe, expect, it } from "vitest";
import { LoopGuard, SqliteAgentStore } from "../../../src/agent/index.js";
import { FakeClock } from "../../helpers/fake-clock.js";
import { webCandidate } from "../pipeline/channel-helpers.js";

const NOW = 1_800_000_000_000;

function guardFixture(selfJid: string | null) {
  const clock = new FakeClock();
  const store = new SqliteAgentStore({ path: ":memory:", clock });
  const guard = new LoopGuard({
    selfJid: () => selfJid,
    ledger: store.ledger,
    replyPrefix: () => "🤖 ",
    maxRequestAgeMs: () => 300_000,
    isKnown: (chat, id) => store.inbox.has(chat, id),
  });
  return { store, guard };
}

describe("LoopGuard for the web conversation", () => {
  it("Given WhatsApp is not connected, when a chat request arrives, then the guard lets it through", () => {
    const { guard } = guardFixture(null);

    expect(guard.check(webCandidate({ chatJid: "web", timestamp: NOW }), NOW)).toBeNull();
  });

  it("Given a chat request that is not in the owner's own WhatsApp chat or that starts like a reply, then it still passes: those checks guard WhatsApp echoes", () => {
    const { guard } = guardFixture("5511900000000@s.whatsapp.net");

    expect(guard.check(webCandidate({ chatJid: "web", fromMe: false, timestamp: NOW }), NOW)).toBeNull();
    expect(guard.check(webCandidate({ chatJid: "web", text: "🤖 hello", timestamp: NOW }), NOW)).toBeNull();
  });

  it("Given a message id the inbox already holds, when it arrives again, then it is a duplicate", () => {
    const { guard, store } = guardFixture(null);
    store.inbox.begin({
      messageId: "msg-1",
      chatJid: "web",
      seq: 0,
      source: "web",
      kind: "text",
      msgTimestamp: NOW,
      receivedAt: NOW,
      status: "done",
      reason: null,
      runId: null,
      textLen: 1,
    });

    expect(guard.check(webCandidate({ chatJid: "web", messageId: "msg-1", timestamp: NOW }), NOW)).toBe(
      "duplicate",
    );
  });

  it("Given a timestamp too old or too far in the future, then the guard calls it stale", () => {
    const { guard } = guardFixture(null);

    expect(guard.check(webCandidate({ chatJid: "web", timestamp: NOW - 301_000 }), NOW)).toBe("stale");
    expect(guard.check(webCandidate({ chatJid: "web", timestamp: NOW + 61_000 }), NOW)).toBe("stale");
  });

  it("Given a WhatsApp candidate, when WhatsApp is not connected, then it is still refused as before", () => {
    const { guard } = guardFixture(null);

    expect(guard.check(webCandidate({ source: "phone", timestamp: NOW }), NOW)).toBe("not_self_chat");
  });
});
