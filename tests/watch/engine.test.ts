import { beforeEach, describe, expect, it } from "vitest";
import { WatchEngine, type WatchEngineDeps } from "../../src/watch/engine.js";
import type { SqliteWatchStore } from "../../src/watch/store.js";
import type { ChatBurst, WatchJob, WatchTarget } from "../../src/watch/types.js";
import { FakeClock } from "../helpers/fake-clock.js";
import { ELAINE, FakeMessageHost, GROUP, quietLogger, SELF, spec, VINI, watchDb } from "./helpers.js";

const MIN = 60_000;

interface Acted {
  job: WatchJob;
  target: WatchTarget;
  burst: ChatBurst;
}

let clock: FakeClock;
let host: FakeMessageHost;
let store: SqliteWatchStore;
let acted: Acted[];
let said: string[];
let paused: boolean;
let outcome: "notified" | "failed";

function engine(over: Partial<WatchEngineDeps> = {}): WatchEngine {
  return new WatchEngine({
    store,
    clock,
    host,
    act: async (input) => {
      acted.push(input);
      return { outcome, runId: null };
    },
    say: async (text) => {
      said.push(text);
    },
    isPaused: () => paused,
    owner: () => host.owner(),
    isOwnMessage: (chat, id) => host.isOwnMessage(chat, id),
    digestRange: (chat, since, until) => host.digestRange(chat, since, until),
    logger: quietLogger,
    ...over,
  });
}

async function advance(e: WatchEngine, ms: number): Promise<void> {
  // Advances in steps of at most 1 min (the timer cap) and lets the engine queue drain at each step.
  for (let left = ms; left > 0; left -= MIN) {
    clock.advance(Math.min(MIN, left));
    await e.flush();
  }
}

beforeEach(() => {
  // A Tuesday at 10:00 local time: inside any business hours.
  clock = new FakeClock(new Date(2026, 10, 24, 10, 0, 0).getTime());
  host = new FakeMessageHost(clock);
  store = watchDb().store;
  acted = [];
  said = [];
  paused = false;
  outcome = "notified";
});

describe("inbound_quiet trigger", () => {
  it("Given three messages from Vince within 40 s, when the chat stays quiet for the debounce, then exactly one action covers the whole burst", async () => {
    store.createJob(spec(), "owner_cli", clock.now());
    const e = engine();
    await e.start();
    host.push({ chatJid: VINI });
    clock.advance(20_000);
    host.push({ chatJid: VINI });
    clock.advance(20_000);
    host.push({ chatJid: VINI });
    await e.flush();

    await advance(e, 2 * MIN);
    expect(acted).toHaveLength(0);
    await advance(e, 2 * MIN);
    expect(acted).toHaveLength(1);
    expect(acted[0]?.burst.count).toBe(3);
    expect(acted[0]?.target.label).toBe("Vince");
    await advance(e, 10 * MIN);
    expect(acted).toHaveLength(1);
    expect(store.listFires(null, 10).map((f) => f.outcome)).toEqual(["notified"]);
  });

  it("Given the owner answers from his phone inside the burst, when the time passes, then nothing is sent and the burst is closed as answered", async () => {
    store.createJob(spec(), "owner_cli", clock.now());
    const e = engine();
    await e.start();
    host.push({ chatJid: VINI });
    clock.advance(MIN);
    host.push({ chatJid: VINI, fromMe: true });
    await e.flush();
    await advance(e, 10 * MIN);
    expect(acted).toHaveLength(0);
    expect(store.listFires(null, 10).map((f) => f.outcome)).toEqual(["skipped_owner_replied"]);
  });

  it("Given a new message after the owner answered, when it stays unanswered, then a new burst acts once", async () => {
    store.createJob(spec(), "owner_cli", clock.now());
    const e = engine();
    await e.start();
    host.push({ chatJid: VINI });
    host.push({ chatJid: VINI, fromMe: true });
    clock.advance(MIN);
    host.push({ chatJid: VINI });
    await e.flush();
    await advance(e, 5 * MIN);
    expect(acted).toHaveLength(1);
    expect(acted[0]?.burst.count).toBe(1);
  });

  it("Given messages in a chat nobody watches and in the owner's own chat, when time passes, then nothing happens", async () => {
    store.createJob(spec(), "owner_cli", clock.now());
    const e = engine();
    await e.start();
    host.push({ chatJid: ELAINE });
    host.push({ chatJid: SELF, fromMe: true });
    await e.flush();
    await advance(e, 10 * MIN);
    expect(acted).toHaveLength(0);
  });

  it("Given two watched chats, when both go quiet, then each gets its own action", async () => {
    store.createJob(spec(), "owner_cli", clock.now());
    const e = engine();
    await e.start();
    host.push({ chatJid: VINI });
    host.push({ chatJid: GROUP });
    await e.flush();
    await advance(e, 4 * MIN);
    expect(acted.map((a) => a.target.label).sort()).toEqual(["Internal group", "Vince"]);
  });

  it("Given a paused watch or a paused assistant, when a burst is due, then nothing is sent", async () => {
    const job = store.createJob(spec(), "owner_cli", clock.now());
    const e = engine();
    await e.start();
    paused = true;
    host.push({ chatJid: VINI });
    await e.flush();
    await advance(e, 4 * MIN);
    expect(acted).toHaveLength(0);
    expect(store.listFires(null, 5)[0]?.outcome).toBe("skipped_paused");

    paused = false;
    store.setState(job.id, "paused", "owner", clock.now());
    host.push({ chatJid: VINI });
    await e.flush();
    await advance(e, 4 * MIN);
    expect(acted).toHaveLength(0);
  });
});

describe("active window", () => {
  it("Given a burst at 19:58 and a window that ends at 20:00, when it is due outside the window, then it waits and is summarized once at 08:00, without a suggestion", async () => {
    clock.set(new Date(2026, 10, 24, 19, 58, 0).getTime());
    store.createJob(
      spec({ activeWindow: { days: [1, 2, 3, 4, 5], from: "08:00", to: "20:00" } }),
      "owner_cli",
      clock.now(),
    );
    const e = engine();
    await e.start();
    host.push({ chatJid: VINI });
    await e.flush();
    await advance(e, 10 * MIN);
    expect(acted).toHaveLength(0);
    expect(said).toHaveLength(0);

    clock.set(new Date(2026, 10, 25, 7, 59, 0).getTime());
    await advance(e, 2 * MIN);
    expect(acted).toHaveLength(0);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("Outside the watches' active hours");
    expect(said[0]).toContain("Vince, 1 message");
  });

  it("Given a burst that becomes due a few minutes before the window opens, when the window opens, then it acts normally and says it was held", async () => {
    clock.set(new Date(2026, 10, 25, 7, 50, 0).getTime());
    store.createJob(
      spec({ activeWindow: { days: [1, 2, 3, 4, 5], from: "08:00", to: "20:00" } }),
      "owner_cli",
      clock.now(),
    );
    const e = engine();
    await e.start();
    host.push({ chatJid: VINI });
    await e.flush();
    await advance(e, 15 * MIN);
    expect(acted).toHaveLength(1);
    expect(acted[0]?.burst.deferred).toBe(true);
  });
});

describe("restarts and the daemon being off", () => {
  it("Given a burst open when the daemon stops, when it starts again, then the burst acts once and never twice", async () => {
    store.createJob(spec(), "owner_cli", clock.now());
    const first = engine();
    await first.start();
    host.push({ chatJid: VINI });
    await first.flush();
    first.stop();

    clock.advance(4 * MIN);
    const second = engine();
    await second.start();
    await second.flush();
    expect(acted).toHaveLength(1);
    second.stop();

    const third = engine();
    await third.start();
    await advance(third, 5 * MIN);
    expect(acted).toHaveLength(1);
  });

  it("Given messages that arrived while the daemon was off for hours, when it starts, then one summary covers them and no suggestion runs", async () => {
    store.createJob(spec(), "owner_cli", clock.now());
    const first = engine();
    await first.start();
    first.stop();
    host.push({ chatJid: VINI }, false);
    host.push({ chatJid: VINI }, false);
    host.push({ chatJid: GROUP }, false);
    clock.advance(5 * 60 * MIN);

    const second = engine();
    await second.start();
    await second.flush();
    expect(acted).toHaveLength(0);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("While I was offline");
    expect(said[0]).toContain("Vince, 2 messages");
  });

  it("Given messages that arrived while the daemon was off for a few minutes, when it starts, then they are handled normally", async () => {
    store.createJob(spec(), "owner_cli", clock.now());
    const first = engine();
    await first.start();
    first.stop();
    host.push({ chatJid: VINI }, false);
    clock.advance(10 * MIN);
    const second = engine();
    await second.start();
    await second.flush();
    expect(acted).toHaveLength(1);
  });

  it("Given an action that was cut by a crash, when the daemon starts, then it is closed as failed and not repeated", async () => {
    const job = store.createJob(spec(), "owner_cli", clock.now());
    store.claimFire({
      jobId: job.id,
      chatJid: VINI,
      fromSeq: 1,
      toSeq: 2,
      outcome: "pending",
      at: clock.now(),
    });
    const e = engine();
    await e.start();
    expect(store.listFires(null, 5)[0]?.outcome).toBe("failed");
    expect(acted).toHaveLength(0);
  });

  it("Given the first activation, when old messages exist, then none of them opens a burst", async () => {
    host.push({ chatJid: VINI }, false);
    store.createJob(spec(), "owner_cli", clock.now());
    const e = engine();
    await e.start();
    await advance(e, 10 * MIN);
    expect(acted).toHaveLength(0);
  });
});

describe("anti-noise limits", () => {
  it("Given a limit of one call per hour, when a second burst is due, then it is skipped and the owner is told once", async () => {
    store.createJob(spec({ maxPerHour: 1 }), "owner_cli", clock.now());
    const e = engine();
    await e.start();
    host.push({ chatJid: VINI });
    await e.flush();
    await advance(e, 4 * MIN);
    host.push({ chatJid: GROUP });
    await e.flush();
    await advance(e, 4 * MIN);
    host.push({ chatJid: VINI });
    await e.flush();
    await advance(e, 4 * MIN);
    expect(acted).toHaveLength(1);
    expect(said.filter((t) => t.includes("limit of 1 notices per hour"))).toHaveLength(1);
  });

  it("Given three failed actions in a row, when the third fails, then the watch pauses itself and tells the owner", async () => {
    outcome = "failed";
    const job = store.createJob(spec(), "owner_cli", clock.now());
    const e = engine();
    await e.start();
    for (let i = 0; i < 3; i++) {
      host.push({ chatJid: VINI });
      await e.flush();
      await advance(e, 4 * MIN);
    }
    expect(store.getJob(job.id)?.state).toBe("paused");
    expect(said.at(-1)).toContain("I paused the watch after 3 failures");
  });
});
