import { afterEach, describe, expect, it } from "vitest";
import { ACCOUNT, type TempWatchDb, teamsEvent, tempWatchDb } from "./teams-helpers.js";

const DAY = 24 * 3_600_000;
let temp: TempWatchDb;

afterEach(() => temp.cleanup());

function reserveAll(
  store: ReturnType<TempWatchDb["open"]>["store"],
  events: ReturnType<typeof teamsEvent>[],
  cursor: string,
  now: number,
  seen: (number | null)[] = [],
): void {
  store.applyTeamsBatch({
    account: ACCOUNT,
    cursor,
    now,
    events,
    apply: (_event, seq) => {
      seen.push(seq);
    },
  });
}

describe("Teams source store", () => {
  it("Given a new batch, when it is applied, then each event gets an increasing seq and the cursor is saved with it", () => {
    temp = tempWatchDb();
    const { store } = temp.open();
    const seen: (number | null)[] = [];
    reserveAll(store, [teamsEvent(), teamsEvent()], "c1", 1000, seen);
    expect(seen).toHaveLength(2);
    expect(seen[0]).not.toBeNull();
    expect((seen[1] as number) > (seen[0] as number)).toBe(true);
    expect(store.loadCursor(ACCOUNT)).toBe("c1");
  });

  it("Given an event already seen, when the same batch is delivered again, then the reservation answers null and the seq of the first delivery is not reused", () => {
    temp = tempWatchDb();
    const { store } = temp.open();
    const event = teamsEvent();
    const first: (number | null)[] = [];
    const again: (number | null)[] = [];
    reserveAll(store, [event], "c1", 1000, first);
    reserveAll(store, [event, teamsEvent()], "c2", 2000, again);
    expect(first[0]).not.toBeNull();
    expect(again[0]).toBeNull();
    expect((again[1] as number) > (first[0] as number)).toBe(true);
  });

  it("Given a failure in the middle of the batch, when the transaction rolls back, then no event id and no cursor stay saved and the same batch works afterwards", () => {
    temp = tempWatchDb();
    const { store } = temp.open();
    reserveAll(store, [teamsEvent()], "c0", 500);
    const events = [teamsEvent(), teamsEvent()];
    let calls = 0;
    expect(() =>
      store.applyTeamsBatch({
        account: ACCOUNT,
        cursor: "c1",
        now: 1000,
        events,
        apply: () => {
          calls += 1;
          if (calls === 2) throw new Error("boom");
        },
      }),
    ).toThrow("boom");
    expect(store.loadCursor(ACCOUNT)).toBe("c0");
    const retry: (number | null)[] = [];
    reserveAll(store, events, "c1", 1500, retry);
    expect(retry.every((seq) => seq !== null)).toBe(true);
    expect(store.loadCursor(ACCOUNT)).toBe("c1");
  });

  it("Given events seen more than 14 days ago, when a later batch arrives, then they are pruned and seq keeps growing", () => {
    temp = tempWatchDb();
    const { store, db } = temp.open();
    const old = teamsEvent();
    const first: (number | null)[] = [];
    reserveAll(store, [old], "c1", 1000, first);
    const next: (number | null)[] = [];
    reserveAll(store, [teamsEvent()], "c2", 1000 + 15 * DAY, next);
    const rows = db.prepare("SELECT event_id FROM watch_source_events").all();
    expect(rows).toHaveLength(1);
    expect((next[0] as number) > (first[0] as number)).toBe(true);
  });

  it("Given the notice flags and the cursor, when set, cleared and the database reopened, then they behave per account and survive the restart", () => {
    temp = tempWatchDb();
    const { store } = temp.open();
    expect(store.loadCursor(ACCOUNT)).toBeNull();
    store.markNotice(ACCOUNT, "login_expired");
    expect(store.noticeGiven(ACCOUNT, "login_expired")).toBe(true);
    expect(store.noticeGiven("other", "login_expired")).toBe(false);
    expect(store.noticeGiven(ACCOUNT, "gap")).toBe(false);
    reserveAll(store, [], "c9", 1000);
    const reopened = temp.open().store;
    expect(reopened.noticeGiven(ACCOUNT, "login_expired")).toBe(true);
    expect(reopened.loadCursor(ACCOUNT)).toBe("c9");
    reopened.clearNotice(ACCOUNT, "login_expired");
    reopened.clearCursor(ACCOUNT);
    expect(reopened.noticeGiven(ACCOUNT, "login_expired")).toBe(false);
    expect(reopened.loadCursor(ACCOUNT)).toBeNull();
  });

  it("Given the Teams tables, when read, then their columns hold only ids, times, cursor and flags", () => {
    temp = tempWatchDb();
    const { db } = temp.open();
    const columns = (table: string) =>
      (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
    expect(columns("watch_source_events")).toEqual(["seq", "event_id", "seen_at"]);
    expect(columns("watch_source_state")).toEqual(["account", "key", "value"]);
  });
});
