import { beforeEach, describe, expect, it } from "vitest";
import { WatchEngine } from "../../src/watch/engine.js";
import { containsTerm, keywordHit, mentionsOwner } from "../../src/watch/match.js";
import type { SqliteWatchStore } from "../../src/watch/store.js";
import type { ChatBurst, WatchJob, WatchTarget } from "../../src/watch/types.js";
import { FakeClock } from "../helpers/fake-clock.js";
import { FakeMessageHost, GROUP, quietLogger, SELF, spec, VINI, watchDb } from "./helpers.js";

const MIN = 60_000;

let clock: FakeClock;
let host: FakeMessageHost;
let store: SqliteWatchStore;
let acted: { job: WatchJob; target: WatchTarget; burst: ChatBurst }[];
let said: string[];
let paused: boolean;

function engine(): WatchEngine {
  return new WatchEngine({
    store,
    clock,
    host,
    act: async (input) => {
      acted.push(input);
      return { outcome: input.job.action === "summarize" ? "summarized" : "notified", runId: null };
    },
    say: async (t) => {
      said.push(t);
    },
    isPaused: () => paused,
    owner: () => host.owner(),
    isOwnMessage: (c, id) => host.isOwnMessage(c, id),
    digestRange: (c, s, u) => host.digestRange(c, s, u),
    logger: quietLogger,
  });
}

async function advance(e: WatchEngine, ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= MIN) {
    clock.advance(Math.min(MIN, left));
    await e.flush();
  }
}

beforeEach(() => {
  clock = new FakeClock(new Date(2026, 10, 24, 10, 0, 0).getTime());
  host = new FakeMessageHost(clock);
  store = watchDb().store;
  acted = [];
  said = [];
  paused = false;
});

const PERSON = [{ chatJid: VINI, label: "Vince", kind: "person" as const }];
const GROUP_ONLY = (groupMode?: "all" | "mentions") => [
  { chatJid: GROUP, label: "Internal group", kind: "group" as const, ...(groupMode ? { groupMode } : {}) },
];

describe("keyword and mention matching", () => {
  it("Given keywords with accents and case, when matched, then whole words match without accent or case and parts of words do not", () => {
    expect(containsTerm("Qual o PRAZO?", "prazo")).toBe(true);
    expect(containsTerm("os prazos mudaram", "prazo")).toBe(false);
    expect(keywordHit("A homologação caiu", ["homologacao", "deploy"])).toBe("homologacao");
    expect(keywordHit("tudo certo", ["deploy"])).toBeNull();
  });

  it("Given the owner's number, LID and names, when a group text mentions him, then it is recognized; a longer number or another name is not", () => {
    const owner = { ids: ["5511900000000", "88001122334455"], names: ["Alice", "Alí"] };
    expect(mentionsOwner("@5511900000000 consegue ver?", owner)).toBe(true);
    expect(mentionsOwner("@88001122334455 olha isso", owner)).toBe(true);
    expect(mentionsOwner("@551190000000099 olha", owner)).toBe(false);
    expect(mentionsOwner("ali, vê isso", owner)).toBe(true);
    expect(mentionsOwner("Alicia vê isso", owner)).toBe(false);
  });
});

describe("keyword trigger", () => {
  it("Given a keyword watch, when plain messages arrive, nothing opens; when one has the keyword, one action covers it and what follows", async () => {
    store.createJob(
      spec({ trigger: "keyword", triggerConfig: { keywords: ["prazo", "urgente"] }, targets: PERSON }),
      "owner_cli",
      clock.now(),
    );
    const e = engine();
    await e.start();
    host.push({ chatJid: VINI, text: "bom dia" });
    await e.flush();
    await advance(e, 10 * MIN);
    expect(acted).toHaveLength(0);
    host.push({ chatJid: VINI, text: "É URGENTE, qual o prazo?" });
    host.push({ chatJid: VINI, text: "me avisa" });
    await e.flush();
    await advance(e, 5 * MIN);
    expect(acted).toHaveLength(1);
    expect(acted[0]?.burst.count).toBe(2);
  });
});

describe("unanswered trigger", () => {
  it("Given 'no reply in 1 hour', when the message waits 59 min nothing happens, at 60 min one notice, and never again for the same message", async () => {
    store.createJob(
      spec({ trigger: "unanswered", triggerConfig: { afterSec: 3600 }, targets: PERSON }),
      "owner_cli",
      clock.now(),
    );
    const e = engine();
    await e.start();
    host.push({ chatJid: VINI });
    await e.flush();
    await advance(e, 59 * MIN);
    expect(acted).toHaveLength(0);
    await advance(e, 2 * MIN);
    expect(acted).toHaveLength(1);
    await advance(e, 3 * 60 * MIN);
    expect(acted).toHaveLength(1);
  });

  it("Given 'no reply in 1 hour', when the owner answers at 30 min, then nothing is sent", async () => {
    store.createJob(
      spec({ trigger: "unanswered", triggerConfig: { afterSec: 3600 }, targets: PERSON }),
      "owner_cli",
      clock.now(),
    );
    const e = engine();
    await e.start();
    host.push({ chatJid: VINI });
    await e.flush();
    await advance(e, 30 * MIN);
    host.push({ chatJid: VINI, fromMe: true });
    await e.flush();
    await advance(e, 60 * MIN);
    expect(acted).toHaveLength(0);
  });
});

describe("group filter", () => {
  it("Given a group in 'mentions' mode, when people talk among themselves, nothing; when someone writes @owner-number, one action", async () => {
    store.createJob(spec({ targets: GROUP_ONLY() }), "owner_cli", clock.now());
    const e = engine();
    await e.start();
    host.push({ chatJid: GROUP, senderJid: VINI, text: "alguém viu o deploy?" });
    await e.flush();
    await advance(e, 10 * MIN);
    expect(acted).toHaveLength(0);
    host.push({ chatJid: GROUP, senderJid: VINI, text: "@5511900000000 pode olhar?" });
    await e.flush();
    await advance(e, 5 * MIN);
    expect(acted).toHaveLength(1);
  });

  it("Given a group in 'mentions' mode, when someone quotes a message of the owner, then it counts as talking to him", async () => {
    store.createJob(spec({ targets: GROUP_ONLY("mentions") }), "owner_cli", clock.now());
    const e = engine();
    await e.start();
    const mine = host.push({ chatJid: GROUP, fromMe: true, text: "subi a versão" });
    await e.flush();
    host.push({ chatJid: GROUP, senderJid: VINI, text: "deu erro aqui", quotedMessageId: mine.id });
    await e.flush();
    await advance(e, 5 * MIN);
    expect(acted).toHaveLength(1);
  });

  it("Given a busy group in 'all' mode with a 30 min interval, when messages keep coming, then the second notice waits for the interval and covers everything in between", async () => {
    store.createJob(spec({ targets: GROUP_ONLY("all") }), "owner_cli", clock.now());
    const e = engine();
    await e.start();
    host.push({ chatJid: GROUP, senderJid: VINI });
    await e.flush();
    await advance(e, 4 * MIN);
    expect(acted).toHaveLength(1);
    for (let i = 0; i < 5; i++) {
      host.push({ chatJid: GROUP, senderJid: VINI });
      await e.flush();
      await advance(e, 4 * MIN);
    }
    expect(acted).toHaveLength(1);
    await advance(e, 15 * MIN);
    expect(acted).toHaveLength(2);
    expect(acted[1]?.burst.count).toBe(5);
  });
});

describe("scheduled summary", () => {
  it("Given a weekday 18:00 summary, when the day had messages, then one summary runs at 18:00 with the day's messages and not again until the next day", async () => {
    store.createJob(
      spec({
        trigger: "schedule",
        action: "summarize",
        triggerConfig: { cron: "0 18 * * 1-5" },
        targets: PERSON,
      }),
      "owner_cli",
      clock.now(),
    );
    const e = engine();
    await e.start();
    clock.advance(MIN);
    host.push({ chatJid: VINI });
    clock.advance(MIN);
    host.push({ chatJid: VINI });
    host.push({ chatJid: SELF, fromMe: true });
    await e.flush();
    clock.set(new Date(2026, 10, 24, 17, 59, 0).getTime());
    await advance(e, 2 * MIN);
    expect(acted).toHaveLength(1);
    expect(acted[0]?.burst.count).toBe(2);
    expect(acted[0]?.job.action).toBe("summarize");
    await advance(e, 30 * MIN);
    expect(acted).toHaveLength(1);
    // Dia seguinte sem mensagem nova: nada a resumir.
    clock.set(new Date(2026, 10, 25, 17, 59, 0).getTime());
    await advance(e, 2 * MIN);
    expect(acted).toHaveLength(1);
  });

  it("Given the daemon was off at 18:00 for hours, when it starts, then the missed summary is skipped and the next one covers the whole period", async () => {
    store.createJob(
      spec({ trigger: "schedule", action: "notify", triggerConfig: { cron: "0 18 * * *" }, targets: PERSON }),
      "owner_cli",
      clock.now(),
    );
    const first = engine();
    await first.start();
    first.stop();
    clock.advance(MIN);
    host.push({ chatJid: VINI }, false);
    clock.set(new Date(2026, 10, 24, 23, 0, 0).getTime());
    const second = engine();
    await second.start();
    await second.flush();
    expect(acted).toHaveLength(0);
    host.push({ chatJid: VINI }, false);
    clock.set(new Date(2026, 10, 25, 17, 59, 0).getTime());
    await advance(second, 2 * MIN);
    expect(acted).toHaveLength(1);
    expect(acted[0]?.burst.count).toBe(2);
  });

  it("Given a scheduled watch edited during the day, when the new time comes, then the summary still covers since the previous one", async () => {
    const job = store.createJob(
      spec({ trigger: "schedule", action: "notify", triggerConfig: { cron: "0 18 * * *" }, targets: PERSON }),
      "owner_cli",
      clock.now(),
    );
    const e = engine();
    await e.start();
    clock.advance(MIN);
    host.push({ chatJid: VINI });
    await e.flush();
    store.updateJob(
      job.id,
      { triggerConfig: { ...job.triggerConfig, cron: "0 12 * * *" } },
      null,
      clock.now(),
    );
    await e.poke();
    clock.advance(MIN);
    host.push({ chatJid: VINI });
    clock.set(new Date(2026, 10, 24, 11, 59, 0).getTime());
    await advance(e, 2 * MIN);
    expect(acted).toHaveLength(1);
    expect(acted[0]?.burst.count).toBe(2);
  });

  it("Given a scheduled watch, when messages arrive during the day, then no burst opens for it", async () => {
    store.createJob(
      spec({ trigger: "schedule", action: "notify", triggerConfig: { cron: "0 18 * * *" }, targets: PERSON }),
      "owner_cli",
      clock.now(),
    );
    const e = engine();
    await e.start();
    host.push({ chatJid: VINI });
    await e.flush();
    expect(store.openBursts()).toEqual([]);
  });
});
