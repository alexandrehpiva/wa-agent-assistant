import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WatchEngine, type WatchEngineDeps } from "../../src/watch/engine.js";
import type { SqliteWatchStore } from "../../src/watch/store.js";
import type { ChatBurst, WatchJob, WatchSpec, WatchTarget } from "../../src/watch/types.js";
import { TEAMS_WATCH_DEFAULTS } from "../../src/watch/types.js";
import { FakeClock } from "../helpers/fake-clock.js";
import { FakeMessageHost, quietLogger, spec } from "./helpers.js";
import {
  ACCOUNT,
  CHAT_GROUP,
  REF_CAROL,
  REF_GROUP,
  type TempWatchDb,
  teamsBatch,
  teamsEvent,
  tempWatchDb,
} from "./teams-helpers.js";

const SEC = 1000;
const HOUR = 3_600_000;

interface Acted {
  job: WatchJob;
  target: WatchTarget;
  burst: ChatBurst;
}

let clock: FakeClock;
let host: FakeMessageHost;
let temp: TempWatchDb;
let store: SqliteWatchStore;
let acted: Acted[];
let said: string[];

function teamsSpec(over: Partial<WatchSpec> = {}): WatchSpec {
  return spec({
    name: "Acme Project",
    debounceSec: TEAMS_WATCH_DEFAULTS.debounceSec,
    ownerGraceSec: TEAMS_WATCH_DEFAULTS.ownerGraceSec,
    triggerConfig: { groupCooldownSec: TEAMS_WATCH_DEFAULTS.groupCooldownSec },
    targets: [
      { chatJid: REF_CAROL, label: "Carol", kind: "person" },
      { chatJid: REF_GROUP, label: "Projeto", kind: "group", groupMode: "mentions" },
    ],
    ...over,
  });
}

function engine(over: Partial<WatchEngineDeps> = {}, withStore = store): WatchEngine {
  return new WatchEngine({
    store: withStore,
    clock,
    host,
    act: async (input) => {
      acted.push(input);
      return { outcome: "notified", runId: null };
    },
    say: async (text) => {
      said.push(text);
    },
    isPaused: () => false,
    owner: () => host.owner(),
    isOwnMessage: async () => false,
    digestRange: async () => null,
    logger: quietLogger,
    ...over,
  });
}

async function advance(e: WatchEngine, ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 60_000) {
    clock.advance(Math.min(60_000, left));
    await e.flush();
  }
}

beforeEach(() => {
  clock = new FakeClock(new Date(2026, 10, 24, 10, 0, 0).getTime());
  host = new FakeMessageHost(clock);
  temp = tempWatchDb();
  store = temp.open().store;
  acted = [];
  said = [];
});

afterEach(() => temp.cleanup());

describe("Teams batches in the watch engine", () => {
  it("Given a watched person, when she writes, then a burst opens and fires once after the 30 s debounce", async () => {
    store.createJob(teamsSpec(), "owner_cli", clock.now());
    const e = engine();
    await e.start();
    await e.ingestTeamsBatch(teamsBatch([teamsEvent({ occurredAt: clock.now() })]));
    const open = store.openBursts();
    expect(open).toHaveLength(1);
    expect(open[0]?.dueAt).toBe(clock.now() + 30 * SEC);
    await advance(e, 20 * SEC);
    expect(acted).toHaveLength(0);
    await advance(e, 20 * SEC);
    expect(acted).toHaveLength(1);
    expect(acted[0]?.target.chatJid).toBe(REF_CAROL);
    expect(acted[0]?.burst.count).toBe(1);
    await advance(e, 5 * 60_000);
    expect(acted).toHaveLength(1);
  });

  it("Given a group in mentions mode, when a message does not mention the owner, then nothing opens; when one does, then it opens", async () => {
    store.createJob(teamsSpec(), "owner_cli", clock.now());
    const e = engine();
    await e.start();
    const at = clock.now();
    await e.ingestTeamsBatch(
      teamsBatch([teamsEvent({ chatId: CHAT_GROUP, chatType: "group", occurredAt: at })]),
    );
    expect(store.openBursts()).toHaveLength(0);
    await e.ingestTeamsBatch(
      teamsBatch([
        teamsEvent({ chatId: CHAT_GROUP, chatType: "group", occurredAt: at + SEC, mentionsSelf: true }),
      ]),
    );
    expect(store.openBursts()).toHaveLength(1);
    await advance(e, 40 * SEC);
    expect(acted).toHaveLength(1);
  });

  it("Given a group in all mode, when messages and an own reply arrive, then every message joins the burst and the reply closes it without a notice", async () => {
    const group = [
      { chatJid: REF_GROUP, label: "Projeto", kind: "group" as const, groupMode: "all" as const },
    ];
    store.createJob(teamsSpec({ targets: group }), "owner_cli", clock.now());
    const e = engine();
    await e.start();
    const at = clock.now();
    const ev = (n: number, over = {}) =>
      teamsEvent({ chatId: CHAT_GROUP, chatType: "group", occurredAt: at + n * SEC, ...over });
    await e.ingestTeamsBatch(teamsBatch([ev(1), ev(2), ev(3)]));
    expect(store.openBursts()[0]?.count).toBe(3);
    await e.ingestTeamsBatch(teamsBatch([ev(5, { fromSelf: true })]));
    expect(store.openBursts()).toHaveLength(0);
    expect(store.listFires(null, 10).map((f) => f.outcome)).toEqual(["skipped_owner_replied"]);
    await advance(e, 5 * 60_000);
    expect(acted).toHaveLength(0);
  });

  it("Given a pending burst, when the daemon restarts on the same SQLite file, then the burst survives, fires once, and redelivering the batch adds nothing", async () => {
    store.createJob(teamsSpec(), "owner_cli", clock.now());
    const first = engine();
    await first.start();
    const batch = teamsBatch([teamsEvent({ occurredAt: clock.now() })], { cursor: "cursor-A" });
    await first.ingestTeamsBatch(batch);
    first.stop();

    const reopened = temp.open().store;
    expect(reopened.loadCursor(ACCOUNT)).toBe("cursor-A");
    const second = engine({}, reopened);
    await second.start();
    await second.ingestTeamsBatch(batch);
    expect(reopened.openBursts()[0]?.count).toBe(1);
    await advance(second, 40 * SEC);
    expect(acted).toHaveLength(1);
    await second.ingestTeamsBatch(batch);
    await advance(second, 5 * 60_000);
    expect(acted).toHaveLength(1);
  });

  it("Given a failure while applying a batch, when the batch is delivered again, then the first attempt left nothing (cursor included) and the retry loses nothing", async () => {
    store.createJob(teamsSpec(), "owner_cli", clock.now());
    const e = engine();
    await e.start();
    const ok = teamsBatch([teamsEvent({ occurredAt: clock.now() })], { cursor: "cursor-1" });
    await e.ingestTeamsBatch(ok);
    const batch = teamsBatch(
      [teamsEvent({ occurredAt: clock.now() + SEC }), teamsEvent({ occurredAt: clock.now() + 2 * SEC })],
      { cursor: "cursor-2" },
    );
    const spy = vi.spyOn(store, "saveBurst").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    await expect(e.ingestTeamsBatch(batch)).rejects.toThrow("disk full");
    spy.mockRestore();
    expect(store.loadCursor(ACCOUNT)).toBe("cursor-1");
    expect(store.openBursts()[0]?.count).toBe(1);
    await e.ingestTeamsBatch(batch);
    expect(store.loadCursor(ACCOUNT)).toBe("cursor-2");
    expect(store.openBursts()[0]?.count).toBe(3);
  });

  it("Given a burst older than the stale limit when it comes due, then the owner gets one summary and no action runs", async () => {
    store.createJob(teamsSpec(), "owner_cli", clock.now());
    const e = engine();
    await e.start();
    await e.ingestTeamsBatch(teamsBatch([teamsEvent({ occurredAt: clock.now() - 3 * HOUR })]));
    await e.poke();
    expect(acted).toHaveLength(0);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("Carol");
    expect(store.listFires(null, 5).map((f) => f.outcome)).toEqual(["stale_on_boot"]);
  });

  it("Given a batch with a gap, when it is applied, then ids and cursor are saved and no burst opens", async () => {
    store.createJob(teamsSpec(), "owner_cli", clock.now());
    const e = engine();
    await e.start();
    await e.ingestTeamsBatch(
      teamsBatch([teamsEvent({ occurredAt: clock.now() })], { gap: true, cursor: "cursor-G" }),
    );
    expect(store.openBursts()).toHaveLength(0);
    expect(store.loadCursor(ACCOUNT)).toBe("cursor-G");
    const rows = temp.open().db.prepare("SELECT COUNT(*) AS n FROM watch_source_events").get() as {
      n: number;
    };
    expect(rows.n).toBe(1);
  });

  it("Given an open burst, when a gap batch brings the owner's own message, then the burst closes without a notice, and a gap message from others opens nothing", async () => {
    store.createJob(teamsSpec(), "owner_cli", clock.now());
    const e = engine();
    await e.start();
    const at = clock.now();
    await e.ingestTeamsBatch(teamsBatch([teamsEvent({ occurredAt: at })]));
    expect(store.openBursts()).toHaveLength(1);
    await e.ingestTeamsBatch(
      teamsBatch([teamsEvent({ occurredAt: at + SEC, fromSelf: true })], { gap: true }),
    );
    expect(store.openBursts()).toHaveLength(0);
    expect(store.listFires(null, 5).map((f) => f.outcome)).toEqual(["skipped_owner_replied"]);
    await e.ingestTeamsBatch(teamsBatch([teamsEvent({ occurredAt: at + 2 * SEC })], { gap: true }));
    expect(store.openBursts()).toHaveLength(0);
  });

  it("Given edited and deleted events, when applied, then they only register the id and open nothing; an empty batch only saves the cursor", async () => {
    store.createJob(teamsSpec(), "owner_cli", clock.now());
    const e = engine();
    await e.start();
    const at = clock.now();
    await e.ingestTeamsBatch(
      teamsBatch([
        teamsEvent({ kind: "message.edited", occurredAt: at }),
        teamsEvent({ kind: "message.deleted", occurredAt: at }),
      ]),
    );
    expect(store.openBursts()).toHaveLength(0);
    await e.ingestTeamsBatch(teamsBatch([], { cursor: "cursor-E" }));
    expect(store.loadCursor(ACCOUNT)).toBe("cursor-E");
  });

  it("Given an unanswered watch on a Teams chat, when a message arrives, then it comes due after the configured time", async () => {
    store.createJob(
      teamsSpec({ trigger: "unanswered", triggerConfig: { afterSec: 600, groupCooldownSec: 0 } }),
      "owner_cli",
      clock.now(),
    );
    const e = engine();
    await e.start();
    await e.ingestTeamsBatch(teamsBatch([teamsEvent({ occurredAt: clock.now() })]));
    expect(store.openBursts()[0]?.dueAt).toBe(clock.now() + 600 * SEC);
  });

  it("Given a keyword watch that somehow targets Teams, when a message arrives, then nothing opens because the text never reaches the engine", async () => {
    store.createJob(
      teamsSpec({ trigger: "keyword", triggerConfig: { keywords: ["urgente"], groupCooldownSec: 0 } }),
      "owner_cli",
      clock.now(),
    );
    const e = engine();
    await e.start();
    await e.ingestTeamsBatch(teamsBatch([teamsEvent({ occurredAt: clock.now() })]));
    expect(store.openBursts()).toHaveLength(0);
  });

  it("Given an event with an account or chat id outside the format, when the batch is applied, then that event is skipped and the rest of the batch is kept", async () => {
    store.createJob(teamsSpec(), "owner_cli", clock.now());
    const e = engine();
    await e.start();
    const at = clock.now();
    await e.ingestTeamsBatch(
      teamsBatch([
        teamsEvent({ chatId: "not a chat id", occurredAt: at }),
        teamsEvent({ account: "someone-else", occurredAt: at }),
        teamsEvent({ occurredAt: at + SEC }),
      ]),
    );
    expect(store.openBursts()[0]?.count).toBe(1);
  });

  it("Given events carrying third-party text, when applied, then no table holds that text", async () => {
    store.createJob(teamsSpec(), "owner_cli", clock.now());
    const e = engine();
    await e.start();
    const marker = "MARCADOR-UNICO-9f3a7c";
    const leaky = {
      ...teamsEvent({ occurredAt: clock.now() }),
      text: marker,
      author: marker,
      topic: marker,
    };
    await e.ingestTeamsBatch(teamsBatch([leaky]));
    await advance(e, 40 * SEC);
    const { db } = temp.open();
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
      name: string;
    }[];
    const dump = tables
      .map(({ name }) => JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all()))
      .join("\n");
    expect(tables.map((t) => t.name)).toContain("watch_source_events");
    expect(dump).not.toContain(marker);
    expect(JSON.stringify(acted)).not.toContain(marker);
  });
});
