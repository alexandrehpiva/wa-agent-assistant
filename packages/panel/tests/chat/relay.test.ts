/**
 * The chat relay against a fake assistant that is a real server: one subscription for every browser, resume without
 * duplicates or gaps (AC-C-16), the ring and the journal for a long absence, presence (the panel side of AC-C-19), the
 * connection event and recovery when the assistant restarts (AC-C-23).
 */
import type { ChatEvent, ChatMessage } from "@wa-agent/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createChatRelay } from "../../src/chat/index.js";
import type { ChatRelay, ChatRelayMessage, ChatSubscription } from "../../src/contracts/chat.js";
import { SocketChatClient } from "../../src/daemon/index.js";
import { FakeChatAssistant } from "../helpers/chat-fake-assistant.js";
import { ManualTimers } from "../helpers/chat-manual-timers.js";
import { waitFor } from "../helpers/chat-wait.js";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface World {
  fake: FakeChatAssistant;
  timers: ManualTimers;
  relay: ChatRelay;
  /** How many times the relay has asked the assistant for its state (one per attempt to subscribe). */
  looks(): number;
}

class CountingClient extends SocketChatClient {
  states = 0;
  override state() {
    this.states += 1;
    return super.state();
  }
}

async function world(
  options: { relay?: Partial<Parameters<typeof createChatRelay>[0]>; pingMs?: number } = {},
): Promise<World> {
  const fake = await FakeChatAssistant.start({ pingMs: options.pingMs ?? 60_000 });
  const timers = new ManualTimers();
  const client = new CountingClient({ socketPath: fake.socketPath });
  const relay = createChatRelay({
    daemon: client,
    timers,
    now: () => 1_700_000_000_000,
    ...options.relay,
  });
  cleanups.push(async () => {
    await relay.close();
    await fake.close();
  });
  return { fake, timers, relay, looks: () => client.states };
}

interface Browser {
  messages: ChatRelayMessage[];
  subscription: ChatSubscription;
  events(): ChatEvent[];
  connections(): boolean[];
  /** The text of the answer as the screen would build it from the events. */
  text(): string;
}

async function open(relay: ChatRelay, lastEventId: number | null = null): Promise<Browser> {
  const messages: ChatRelayMessage[] = [];
  const subscription = await relay.subscribe(lastEventId, (message) => messages.push(message));
  cleanups.push(() => subscription.unsubscribe());
  const events = () => messages.flatMap((m) => (m.kind === "event" ? [m.event] : []));
  return {
    messages,
    subscription,
    events,
    connections: () => messages.flatMap((m) => (m.kind === "connection" ? [m.connection.connected] : [])),
    text() {
      let text = "";
      for (const event of events()) {
        if (event.type === "assistant.delta") text = text.slice(0, event.offset) + event.text;
        if (event.type === "assistant.snapshot") text = event.text;
        if (event.type === "assistant.message") text = event.message.text;
      }
      return text;
    },
  };
}

function assistantMessage(seq: number, text: string, turnId: string): ChatMessage {
  return {
    id: `msg-${seq}`,
    seq,
    role: "assistant",
    text,
    replyTo: null,
    replyTos: [],
    pinnedAt: null,
    flags: [],
    subjectId: null,
    clientId: null,
    turnId,
    cards: [],
    attachments: [],
    pendingRefs: [],
    at: 1_700_000_000_000,
  };
}

const typesOf = (events: ChatEvent[]) => events.map((event) => event.type);
const idsOf = (events: ChatEvent[]) => events.filter((e) => e.type !== "assistant.delta").map((e) => e.id);

describe("one subscription for every browser", () => {
  it("Given two browsers, When both are attached, Then the assistant sees ONE stream and each browser gets the live events", async () => {
    // Given a relay and no browser: nothing is open
    const { fake, relay } = await world();
    expect(fake.openStreams).toBe(0);
    // When two browsers attach
    const first = await open(relay);
    const second = await open(relay);
    await waitFor(() => fake.openStreams === 1 && first.connections().includes(true));
    fake.publish({ type: "turn.started", turnId: "t1" });
    await waitFor(() => first.events().length === 1 && second.events().length === 1);
    // Then there is one stream, opened from the assistant's last id, and both got the event
    expect(fake.streamRequests).toHaveLength(1);
    expect(typesOf(first.events())).toEqual(["turn.started"]);
    expect(typesOf(second.events())).toEqual(["turn.started"]);
  });

  it("Given the last browser leaves, When no approval waits, Then the stream closes and the assistant is told zero tabs", async () => {
    // Given one attached browser and an open stream
    const { fake, relay } = await world();
    const browser = await open(relay);
    await waitFor(() => fake.openStreams === 1);
    await waitFor(() => fake.presence.length === 1);
    // When it leaves
    browser.subscription.unsubscribe();
    // Then the stream closes and the zero is reported at once, without waiting for the debounce
    await waitFor(() => fake.openStreams === 0);
    await waitFor(() => fake.presence.at(-1) === 0);
  });

  it("Given an approval waits, When the last browser leaves, Then the stream stays until the approval is resolved", async () => {
    // Given an assistant with a pending approval and one browser
    const { fake, relay } = await world();
    fake.approvals.set("a1", "pending");
    const browser = await open(relay);
    await waitFor(() => fake.openStreams === 1);
    // When the browser leaves
    browser.subscription.unsubscribe();
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Then the subscription is kept, and zero tabs is what the assistant hears
    expect(fake.openStreams).toBe(1);
    // And when the approval is resolved (on WhatsApp, say), the subscription is let go
    fake.approvals.set("a1", "approved");
    fake.publish({ type: "approval.resolved", approvalId: "a1", decision: "approved", via: "whatsapp" });
    await waitFor(() => fake.openStreams === 0);
  });

  it("Given an approval waiting at start, When the panel starts, Then it subscribes without any browser", async () => {
    // Given an assistant that already has a pending approval
    const { fake, relay } = await world();
    fake.approvals.set("a1", "pending");
    // When the relay looks at the assistant once at start
    await relay.start();
    // Then it follows the stream
    await waitFor(() => fake.openStreams === 1);
  });

  it("Given no approval at start, When the panel starts, Then nothing is opened", async () => {
    const { fake, relay } = await world();
    await relay.start();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fake.openStreams).toBe(0);
  });
});

describe("resuming without duplicates or gaps (AC-C-16, server side)", () => {
  it("Given the link to the assistant drops mid-answer, When the relay resubscribes, Then the browser ends with the whole text once", async () => {
    // Given a browser following an answer that has written "Hel"
    const { fake, timers, relay } = await world();
    const browser = await open(relay);
    await waitFor(() => fake.openStreams === 1);
    fake.publish({ type: "turn.started", turnId: "t1" });
    fake.delta("t1", "Hel");
    await waitFor(() => browser.text() === "Hel");
    // When the link drops and the relay comes back after its pause
    fake.dropStreams();
    await waitFor(() => browser.connections().at(-1) === false);
    fake.delta("t1", "lo");
    timers.advance(1000);
    await waitFor(() => fake.openStreams === 1 && browser.connections().at(-1) === true);
    fake.delta("t1", " there");
    fake.publish({
      type: "assistant.message",
      turnId: "t1",
      message: assistantMessage(2, "Hello there", "t1"),
    });
    fake.running = null;
    await waitFor(() => typesOf(browser.events()).includes("assistant.message"));
    // Then the text is whole (nothing missing, nothing doubled), the turn event came once, and it resumed after the last id
    expect(browser.text()).toBe("Hello there");
    expect(browser.events().filter((e) => e.type === "turn.started")).toHaveLength(1);
    expect(fake.streamRequests.at(-1)?.after).toBe(1);
  });

  it("Given a browser that reconnects with its last id, When the ring covers it, Then it gets only what it missed, in order", async () => {
    // Given a relay that has seen four events
    const { fake, relay } = await world();
    const first = await open(relay);
    await waitFor(() => fake.openStreams === 1);
    fake.publish({ type: "turn.started", turnId: "t1" });
    fake.publish({ type: "tool.started", turnId: "t1", toolCallId: "k", tool: "wa_x", label: "Reading" });
    fake.publish({ type: "tool.finished", turnId: "t1", toolCallId: "k", ok: true, durationMs: 5 });
    fake.publish({ type: "turn.finished", turnId: "t1", durationMs: 50 });
    await waitFor(() => first.events().length === 4);
    // When a second browser comes back saying it saw up to id 2
    const returning = await open(relay, 2);
    // Then it gets ids 3 and 4 once each, from the ring, with no new request to the assistant
    expect(idsOf(returning.events())).toEqual([3, 4]);
    expect(fake.streamRequests).toHaveLength(1);
  });

  it("Given a turn in progress, When a browser arrives, Then it gets one snapshot with the text so far and the last stored id", async () => {
    // Given a turn that has written "Working on it" and three stored events
    const { fake, relay } = await world();
    const early = await open(relay);
    await waitFor(() => fake.openStreams === 1);
    fake.publish({ type: "turn.started", turnId: "t1" });
    fake.publish({ type: "tool.started", turnId: "t1", toolCallId: "k", tool: "wa_x", label: "Reading" });
    fake.delta("t1", "Working ");
    fake.delta("t1", "on it");
    await waitFor(() => early.text() === "Working on it");
    // When another browser attaches
    const late = await open(relay, 2);
    // Then it gets exactly one snapshot, equal to what the first one built from deltas, carrying id 2
    const snapshots = late.events().filter((e) => e.type === "assistant.snapshot");
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toMatchObject({ turnId: "t1", text: "Working on it", id: 2 });
    expect(late.text()).toBe(early.text());
    // And live deltas after it continue the same text
    fake.delta("t1", " now");
    await waitFor(() => late.text() === "Working on it now" && early.text() === "Working on it now");
  });

  it("Given the relay connects in the middle of a turn, When the assistant sends its snapshot, Then the browser builds the text from it", async () => {
    // Given an assistant already writing an answer when the first browser arrives
    const { fake, relay } = await world();
    fake.publish({ type: "turn.started", turnId: "t1" });
    fake.running = { turnId: "t1", text: "Part one. " };
    // When the browser attaches saying it saw id 1
    const browser = await open(relay, 1);
    await waitFor(() => browser.text() === "Part one. ");
    fake.delta("t1", "Part two.");
    // Then deltas continue the snapshot
    await waitFor(() => browser.text() === "Part one. Part two.");
  });

  it("Given an event that arrives twice, When the stream repeats it, Then the browser gets it once", async () => {
    // Given a browser and an event the assistant repeats after a reconnection
    const { fake, relay } = await world();
    const browser = await open(relay);
    await waitFor(() => fake.openStreams === 1);
    const event = fake.publish({ type: "turn.started", turnId: "t1" });
    await waitFor(() => browser.events().length === 1);
    // When the same line is written again
    fake.writeRaw(JSON.stringify(event));
    fake.publish({ type: "turn.finished", turnId: "t1", durationMs: 5 });
    await waitFor(() => browser.events().length === 2);
    // Then the repeat was dropped
    expect(idsOf(browser.events())).toEqual([1, 2]);
  });

  it("Given a browser whose sink throws, When an event comes, Then the others still get it and the broken one is let go", async () => {
    // Given one broken and one good browser
    const { fake, relay } = await world();
    const broken = await relay.subscribe(null, () => {
      throw new Error("socket closed");
    });
    cleanups.push(() => broken.unsubscribe());
    const good = await open(relay);
    await waitFor(() => fake.openStreams === 1);
    // When an event arrives
    fake.publish({ type: "turn.started", turnId: "t1" });
    // Then the good one got it
    await waitFor(() => good.events().length === 1);
  });
});

describe("a browser with no resume point", () => {
  it("Given events that happened while nobody was attached, When a browser attaches with no id, Then it gets none of them", async () => {
    // Given a relay that followed one browser and let go, and events that came after
    const { fake, relay } = await world();
    const first = await open(relay);
    await waitFor(() => fake.openStreams === 1);
    fake.publish({ type: "turn.started", turnId: "t1" });
    await waitFor(() => first.events().length === 1);
    first.subscription.unsubscribe();
    await waitFor(() => fake.openStreams === 0);
    fake.publish({ type: "tool.started", turnId: "t1", toolCallId: "k", tool: "wa_x", label: "Reading" });
    fake.publish({ type: "turn.finished", turnId: "t1", durationMs: 5 });
    // When a browser attaches with no resume point
    const late = await open(relay);
    await waitFor(() => fake.openStreams === 1 && late.connections().at(-1) === true);
    fake.publish({ type: "notice", code: "paused", text: "live" });
    await waitFor(() => late.events().length === 1);
    // Then it heard only what came after it, from id 4
    expect(idsOf(late.events())).toEqual([4]);
  });
});

describe("the first subscriptions, before the relay follows the assistant (review finding)", () => {
  it("Given a browser with no resume point and a second one with an old resume point attaching while the relay is still connecting, Then the second gets every event after its point, once", async () => {
    // Given an assistant whose journal already holds ids 1 to 30, and a relay that has not looked at it yet
    const { fake, relay } = await world();
    for (let n = 0; n < 30; n += 1) fake.publish({ type: "notice", code: "paused", text: `n${n}` });
    // When a browser with no resume point attaches and, before the connection is up, another one resumes from id 10
    const first = await open(relay);
    const second = await open(relay, 10);
    await waitFor(() => fake.openStreams >= 1 && second.connections().includes(true));
    fake.publish({ type: "notice", code: "paused", text: "live" });
    await waitFor(() => idsOf(second.events()).includes(31));
    // Then the second one got ids 11 to 31 in order, none twice and none missing; the first only what is new
    expect(idsOf(second.events())).toEqual(Array.from({ length: 21 }, (_, index) => 11 + index));
    expect(idsOf(first.events())).toEqual([31]);
  });

  it("Given a browser with an old resume point attaching first and one with a newer point attaching during the connection, Then both are complete", async () => {
    const { fake, relay } = await world();
    for (let n = 0; n < 30; n += 1) fake.publish({ type: "notice", code: "paused", text: `n${n}` });
    const older = await open(relay, 5);
    const newer = await open(relay, 20);
    await waitFor(() => fake.openStreams >= 1 && newer.connections().includes(true));
    fake.publish({ type: "notice", code: "paused", text: "live" });
    await waitFor(() => idsOf(newer.events()).includes(31) && idsOf(older.events()).includes(31));
    expect(idsOf(older.events())).toEqual(Array.from({ length: 26 }, (_, index) => 6 + index));
    expect(idsOf(newer.events())).toEqual(Array.from({ length: 11 }, (_, index) => 21 + index));
  });
});

describe("a resume point the assistant never reached (review finding)", () => {
  it("Given a browser whose resume point is past the newest event, When it attaches, Then it is treated as having none and hears what comes next", async () => {
    // Given a relay that already follows an assistant whose newest id is 3
    const { fake, relay } = await world();
    const watcher = await open(relay);
    await waitFor(() => fake.openStreams === 1);
    for (let n = 0; n < 3; n += 1) fake.publish({ type: "notice", code: "paused", text: `n${n}` });
    await waitFor(() => watcher.events().length === 3);
    // When a browser attaches with a point nothing ever had, and then a new event happens
    const stray = await open(relay, 9_007_199_254_740_000);
    fake.publish({ type: "notice", code: "paused", text: "next" });
    await waitFor(() => idsOf(stray.events()).includes(4));
    // Then it did not get the old ones and was not left deaf: it got id 4
    expect(idsOf(stray.events())).toEqual([4]);
  });

  it("Given such a browser is the first one and the relay has not looked yet, When the relay connects, Then it still hears what comes next", async () => {
    const { fake, relay } = await world();
    for (let n = 0; n < 3; n += 1) fake.publish({ type: "notice", code: "paused", text: `n${n}` });
    const stray = await open(relay, 9_007_199_254_740_000);
    await waitFor(() => fake.openStreams >= 1 && stray.connections().includes(true));
    fake.publish({ type: "notice", code: "paused", text: "next" });
    await waitFor(() => idsOf(stray.events()).includes(4));
    expect(idsOf(stray.events())).toEqual([4]);
  });
});

describe("a long absence (older than the ring)", () => {
  it("Given a browser older than the ring, When it attaches, Then the journal of the assistant fills the gap in order", async () => {
    // Given a relay with a ring of 3 that has seen ids 1 to 8
    const { fake, relay } = await world({ relay: { ringSize: 3 } });
    const watcher = await open(relay);
    await waitFor(() => fake.openStreams === 1);
    for (let n = 0; n < 8; n += 1) {
      fake.publish({ type: "notice", code: "paused", text: `n${n}` });
    }
    await waitFor(() => watcher.events().length === 8);
    // When a browser that last saw id 2 attaches
    const returning = await open(relay, 2);
    // Then it gets ids 3 to 8 once each, the older ones from the journal and the rest from the ring
    expect(idsOf(returning.events())).toEqual([3, 4, 5, 6, 7, 8]);
    // And the assistant was asked for the journal after id 2 on a stream of its own, which it closed
    expect(fake.streamRequests.map((r) => r.after)).toContain(2);
    await waitFor(() => fake.openStreams === 1);
  });

  it("Given a browser older than the ring while the assistant is down, When it attaches, Then it still attaches", async () => {
    // Given a relay that has seen events and an assistant that then stops answering
    const { fake, relay } = await world({ relay: { ringSize: 2 } });
    const watcher = await open(relay);
    await waitFor(() => fake.openStreams === 1);
    for (let n = 0; n < 5; n += 1) fake.publish({ type: "notice", code: "paused", text: `n${n}` });
    await waitFor(() => watcher.events().length === 5);
    await fake.stop();
    // When an old browser attaches
    const returning = await open(relay, 1);
    // Then the attach does not fail, and the browser is told the link is down
    await waitFor(() => returning.connections().at(-1) === false);
  });
});

describe("presence (the panel side of AC-C-19)", () => {
  it("Given browsers coming and going, When the count changes, Then it is reported after the quiet time and every 30 s", async () => {
    // Given one browser attached and the first count reported at once
    const { fake, timers, relay } = await world();
    const first = await open(relay);
    await waitFor(() => fake.presence.length === 1);
    expect(fake.presence).toEqual([1]);
    // When two more attach in quick succession
    const second = await open(relay);
    const third = await open(relay);
    timers.advance(1999);
    await new Promise((resolve) => setTimeout(resolve, 30));
    // Then nothing was sent before the 2 s of quiet
    expect(fake.presence).toEqual([1]);
    timers.advance(1);
    await waitFor(() => fake.presence.length === 2);
    // And the count sent is the final one, once
    expect(fake.presence).toEqual([1, 3]);
    // And after 30 s the same count is sent again
    timers.advance(30_000);
    await waitFor(() => fake.presence.length === 3);
    expect(fake.presence.at(-1)).toBe(3);
    // And when one leaves, the new count follows after the quiet time
    second.subscription.unsubscribe();
    timers.advance(2000);
    await waitFor(() => fake.presence.at(-1) === 2);
    third.subscription.unsubscribe();
    first.subscription.unsubscribe();
  });

  it("Given every browser closed, When the zero is reported, Then no timer is left running", async () => {
    // Given one browser
    const { fake, timers, relay } = await world();
    const browser = await open(relay);
    await waitFor(() => fake.presence.length === 1);
    // When it leaves
    browser.subscription.unsubscribe();
    await waitFor(() => fake.presence.at(-1) === 0);
    // Then the relay holds no timer (no refresh of a count nobody has)
    expect(timers.pending).toBe(0);
  });
});

describe("the connection event and recovery (AC-C-23, server side)", () => {
  it("Given an assistant that is down, When a browser attaches, Then it is told there is no connection, and it recovers when the assistant returns", async () => {
    // Given an assistant that is not answering
    const { fake, timers, relay } = await world();
    await fake.stop();
    // When a browser attaches
    const browser = await open(relay);
    await waitFor(() => browser.connections().length === 1);
    expect(browser.messages[0]).toMatchObject({
      kind: "connection",
      connection: { connected: false, reason: "unavailable" },
    });
    // And the assistant comes back before the relay's next look
    await fake.restart();
    timers.advance(1000);
    // Then the browser is told the link is up
    await waitFor(() => browser.connections().at(-1) === true);
    fake.publish({ type: "turn.started", turnId: "t1" });
    await waitFor(() => browser.events().length === 1);
  });

  it("Given an assistant that restarts mid-turn, When it is back, Then the relay resumes from the last id without repeating", async () => {
    // Given a browser that saw two events
    const { fake, timers, relay } = await world();
    const browser = await open(relay);
    await waitFor(() => fake.openStreams === 1);
    fake.publish({ type: "turn.started", turnId: "t1" });
    fake.publish({ type: "tool.started", turnId: "t1", toolCallId: "k", tool: "wa_x", label: "Reading" });
    await waitFor(() => browser.events().length === 2);
    // When the assistant stops, the browser is told, the assistant returns with a third event in its journal
    await fake.stop();
    await waitFor(() => browser.connections().at(-1) === false);
    await fake.restart();
    fake.publish({ type: "tool.finished", turnId: "t1", toolCallId: "k", ok: true, durationMs: 9 });
    timers.advance(1000);
    // Then the browser gets the third event once and the link is up again
    await waitFor(() => browser.connections().at(-1) === true && browser.events().length === 3);
    expect(idsOf(browser.events())).toEqual([1, 2, 3]);
    expect(fake.streamRequests.at(-1)?.after).toBe(2);
  });

  it("Given repeated failures, When the relay retries, Then the pause doubles up to its cap", async () => {
    // Given an assistant that is down and a relay with a 1 s base and a 4 s cap, counting its looks at the assistant
    const { fake, timers, relay, looks } = await world({ relay: { retryBaseMs: 1000, retryMaxMs: 4000 } });
    await fake.stop();
    const browser = await open(relay, 0);
    await waitFor(() => browser.connections().length === 1);
    expect(looks()).toBe(1);
    // When time passes, Then each look comes after 1 s, 2 s, 4 s and 4 s (the cap)
    for (const [pause, expected] of [
      [1000, 2],
      [2000, 3],
      [4000, 4],
      [4000, 5],
    ] as const) {
      timers.advance(pause - 1);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(looks()).toBe(expected - 1);
      timers.advance(1);
      await waitFor(() => looks() === expected);
      // The failure of that look is processed (and the next retry timer set) before the clock moves again.
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
  });

  it("Given a web channel that is off, When a browser attaches, Then it is told the reason and the next look is a minute away", async () => {
    // Given an assistant with the channel off
    const { fake, timers, relay } = await world();
    fake.enabled = false;
    // When a browser attaches
    const browser = await open(relay);
    await waitFor(() => browser.connections().length === 1);
    // Then it knows why, and turning the channel on is noticed at the next look
    expect(browser.messages[0]).toMatchObject({
      connection: { connected: false, reason: "channel_disabled" },
    });
    fake.enabled = true;
    timers.advance(59_999);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(browser.connections()).toEqual([false]);
    timers.advance(1);
    await waitFor(() => browser.connections().at(-1) === true);
  });

  it("Given the relay is closed, When the assistant goes on, Then nothing more is sent to browsers", async () => {
    // Given an attached browser
    const { fake, relay } = await world();
    const browser = await open(relay);
    await waitFor(() => fake.openStreams === 1);
    // When the relay is closed
    await relay.close();
    await waitFor(() => fake.openStreams === 0);
    fake.publish({ type: "turn.started", turnId: "t1" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    // Then the browser heard nothing more
    expect(browser.events()).toEqual([]);
  });
});
