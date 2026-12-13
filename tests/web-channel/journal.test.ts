import { describe, expect, it } from "vitest";
import { ChatJournal } from "../../src/web-channel/journal.js";
import { FakeClock } from "../helpers/fake-clock.js";
import { collector, openStore, STARTED, tempDir } from "./helpers.js";

const DAY = 24 * 60 * 60 * 1000;

function setup() {
  const clock = new FakeClock();
  const store = openStore(clock);
  const journal = new ChatJournal({ events: store.channelEvents, clock });
  return { clock, store, journal };
}

describe("journal ids and storage (AC-C-10)", () => {
  it("Given events published one after another, when reading them back, then the ids rise by one with no gap", () => {
    const { journal, store } = setup();
    const ids = [
      journal.publish({ type: "turn.queued", turnId: "t1", position: 1 }),
      journal.publish(STARTED),
      journal.publish({ type: "turn.finished", turnId: "t1", durationMs: 5 }),
    ].map((event) => event.id);
    expect(ids).toEqual([1, 2, 3]);
    expect(store.channelEvents.after("web", 0).map((row) => row.seq)).toEqual([1, 2, 3]);
    expect(journal.lastId()).toBe(3);
  });

  it("Given a journal that is opened again on the same database, when publishing, then the numbering goes on", () => {
    const dir = tempDir();
    const clock = new FakeClock();
    const first = openStore(clock, dir);
    new ChatJournal({ events: first.channelEvents, clock }).publish(STARTED);
    first.close();
    const second = openStore(clock, dir);
    const journal = new ChatJournal({ events: second.channelEvents, clock });
    expect(journal.lastId()).toBe(1);
    expect(journal.publish(STARTED).id).toBe(2);
  });

  it("Given text deltas, when publishing them, then none is stored and each carries the id of the last stored event", () => {
    const { journal, store } = setup();
    const seen = collector();
    journal.subscribe(null, seen.push);
    journal.publish(STARTED);
    journal.publishDelta("t1", 0, "Hel");
    journal.publishDelta("t1", 3, "lo");
    expect(store.channelEvents.after("web", 0).map((row) => row.type)).toEqual(["turn.started"]);
    expect(seen.lines).toMatchObject([
      { type: "turn.started", id: 1 },
      { type: "assistant.delta", id: 1, offset: 0, text: "Hel" },
      { type: "assistant.delta", id: 1, offset: 3, text: "lo" },
    ]);
    expect(journal.publish({ type: "turn.finished", turnId: "t1", durationMs: 1 }).id).toBe(2);
  });

  it("Given an event that breaks the contract, when publishing, then it throws and nothing is stored", () => {
    const { journal, store } = setup();
    expect(() => journal.publish({ type: "turn.queued", turnId: "t1", position: 0 })).toThrow();
    expect(store.channelEvents.lastSeq("web")).toBe(0);
    expect(journal.lastId()).toBe(0);
  });

  it("Given a delta or a snapshot, when asking the journal to store it, then it refuses", () => {
    const { journal } = setup();
    expect(() => journal.publish({ type: "assistant.delta", turnId: "t1", offset: 0, text: "x" })).toThrow(
      /not stored/,
    );
    expect(() => journal.publish({ type: "assistant.snapshot", turnId: "t1", text: "x" })).toThrow(
      /not stored/,
    );
  });

  it("Given events older than seven days, when pruning, then they go, the newest stays and the numbering does not go back", () => {
    const { journal, clock, store } = setup();
    journal.publish(STARTED);
    journal.publish(STARTED);
    clock.advance(8 * DAY);
    journal.publish(STARTED);
    expect(journal.prune()).toBe(2);
    expect(store.channelEvents.after("web", 0).map((row) => row.seq)).toEqual([3]);
    clock.advance(30 * DAY);
    journal.prune();
    expect(store.channelEvents.after("web", 0).map((row) => row.seq)).toEqual([3]);
    expect(journal.publish(STARTED).id).toBe(4);
  });

  it("Given an event kept exactly seven days, when pruning, then it stays", () => {
    const { journal, clock, store } = setup();
    journal.publish(STARTED);
    journal.publish(STARTED);
    clock.advance(7 * DAY);
    expect(journal.prune()).toBe(0);
    expect(store.channelEvents.lastSeq("web")).toBe(2);
  });
});

describe("journal subscribers (AC-C-11, replay side)", () => {
  it("Given events 1 to 5, when a client asks for the ones after 2, then it gets 3 to 5 in order and then the live ones", () => {
    const { journal } = setup();
    for (let i = 0; i < 5; i++) journal.publish(STARTED);
    const seen = collector();
    journal.subscribe(2, seen.push);
    expect(seen.lines.map((line) => ("id" in line ? line.id : null))).toEqual([3, 4, 5]);
    journal.publish(STARTED);
    expect(seen.lines.map((line) => ("id" in line ? line.id : null))).toEqual([3, 4, 5, 6]);
  });

  it("Given a client that does not say what it has, when it follows, then it gets only what comes next", () => {
    const { journal } = setup();
    journal.publish(STARTED);
    const seen = collector();
    journal.subscribe(null, seen.push);
    expect(seen.lines).toEqual([]);
    journal.publish(STARTED);
    expect(seen.lines).toHaveLength(1);
  });

  it("Given more events than one replay page, when a client resumes from the start, then it gets every one in order", () => {
    const { journal } = setup();
    for (let i = 0; i < 1203; i++) journal.publish(STARTED);
    const seen = collector();
    journal.subscribe(0, seen.push);
    const ids = seen.lines.map((line) => ("id" in line ? line.id : -1));
    expect(ids).toHaveLength(1203);
    expect(ids).toEqual(Array.from({ length: 1203 }, (_, i) => i + 1));
  });

  it("Given a turn in progress, when a client connects, then one snapshot follows the replay with the id of the last stored event and takes no id", () => {
    const { journal } = setup();
    journal.publish(STARTED);
    journal.publish({ type: "tool.started", turnId: "t1", toolCallId: "c1", tool: "wa_x", label: "Looking" });
    journal.setSnapshotSource(() => ({ turnId: "t1", text: "Partial answer so" }));
    const seen = collector();
    journal.subscribe(1, seen.push);
    expect(seen.lines).toMatchObject([
      { type: "tool.started", id: 2 },
      { type: "assistant.snapshot", id: 2, turnId: "t1", text: "Partial answer so" },
    ]);
    // Nothing consumed an id: the next stored event is 3.
    expect(journal.publish({ type: "turn.finished", turnId: "t1", durationMs: 1 }).id).toBe(3);
    expect(seen.lines.at(-1)).toMatchObject({ type: "turn.finished", id: 3 });
  });

  it("Given no turn in progress, when a client connects, then there is no snapshot", () => {
    const { journal } = setup();
    journal.publish(STARTED);
    const seen = collector();
    journal.subscribe(0, seen.push);
    expect(seen.lines.map((l) => l.type)).toEqual(["turn.started"]);
  });

  it("Given a client that unsubscribes, when events come, then it no longer receives them", () => {
    const { journal } = setup();
    const seen = collector();
    const stop = journal.subscribe(null, seen.push);
    stop();
    journal.publish(STARTED);
    expect(seen.lines).toEqual([]);
    expect(journal.subscribers).toBe(0);
  });

  it("Given a listener that throws, when an event comes, then that client is dropped and the others still get it", () => {
    const { journal } = setup();
    const good = collector();
    journal.subscribe(null, () => {
      throw new Error("closed");
    });
    journal.subscribe(null, good.push);
    journal.publish(STARTED);
    journal.publish(STARTED);
    expect(good.lines).toHaveLength(2);
    expect(journal.subscribers).toBe(1);
  });

  it("Given a stored row this version cannot read, when replaying, then it is skipped and the rest still arrives", () => {
    const { store, journal } = setup();
    journal.publish(STARTED);
    store.channelEvents.append("web", { type: "future.kind", payload: { x: 1 }, at: 1 });
    store.channelEvents.append("web", {
      type: "turn.queued",
      payload: { turnId: "t1", position: "two" },
      at: 1,
    });
    // The journal opened before the foreign rows does not know their ids: a new one reads the store.
    const fresh = new ChatJournal({ events: store.channelEvents, clock: new FakeClock() });
    const seen = collector();
    fresh.subscribe(0, seen.push);
    expect(seen.lines.map((l) => ("id" in l ? l.id : null))).toEqual([1]);
  });
});
