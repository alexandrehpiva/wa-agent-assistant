/**
 * Store of the Teams reply drafts over a real SQLite file: a single send through the conditional claim, text erased
 * at every end, deadline, restart (a new object over the same file) and idempotent migration.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type NewTeamsReply,
  SqliteTeamsReplyStore,
  TEAMS_REPLY_OUTCOMES,
  watchTeamsReplyMigration,
} from "../../../src/watch/teams/reply-store.js";

const T0 = 1_800_000_000_000;
const TTL = 30 * 60_000;
const DRAFT = "Hi Carol, tomorrow at 10 works.";

let dir: string;
let dbs: DatabaseSync[];

function open(): { db: DatabaseSync; store: SqliteTeamsReplyStore } {
  const db = new DatabaseSync(join(dir, "agent.sqlite"));
  dbs.push(db);
  return { db, store: new SqliteTeamsReplyStore(db) };
}

function entry(over: Partial<NewTeamsReply> = {}): NewTeamsReply {
  return {
    jobId: "wch_1",
    jobName: "Acme Project",
    account: "work",
    chatId: "19:carol@unq.gbl.spaces",
    label: "Carol",
    kind: "person",
    draftText: DRAFT,
    cardMessageId: "3EB0CARD1",
    burst: { firstAt: T0 - 60_000, lastAt: T0, count: 2 },
    now: T0,
    ttlMs: TTL,
    ...over,
  };
}

function textColumn(db: DatabaseSync): unknown[] {
  return db
    .prepare("SELECT draft_text FROM watch_teams_replies")
    .all()
    .map((r) => r.draft_text);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "teams-replies-"));
  dbs = [];
});

afterEach(() => {
  for (const db of dbs) if (db.isOpen) db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("SqliteTeamsReplyStore", () => {
  it("given a pending draft, when the send is claimed twice, then only the first claim gets the exact text", () => {
    const { store } = open();
    const row = store.create(entry());

    expect(store.claimSend(row.id, T0 + 1)).toBe(DRAFT);
    expect(store.claimSend(row.id, T0 + 2)).toBeNull();
    expect(store.get(row.id)?.state).toBe("sending");
  });

  it("given a draft past its deadline, when the send is claimed, then nothing is returned and it stays unsent", () => {
    const { store } = open();
    const row = store.create(entry());

    expect(store.claimSend(row.id, T0 + TTL)).toBeNull();
    expect(store.overdue(T0 + TTL).map((r) => r.id)).toEqual([row.id]);
    expect(store.pending(T0 + TTL)).toEqual([]);
  });

  it("given a claimed send, when it finishes sent or failed, then the text is erased and only metadata stays", () => {
    const { db, store } = open();
    const sent = store.create(entry());
    const failed = store.create(entry({ cardMessageId: "3EB0CARD2" }));
    store.claimSend(sent.id, T0 + 1);
    store.claimSend(failed.id, T0 + 1);

    expect(store.finishSend(sent.id, "sent", TEAMS_REPLY_OUTCOMES.sent, null, T0 + 2)).toBe(true);
    expect(
      store.finishSend(failed.id, "failed", TEAMS_REPLY_OUTCOMES.uncertain, "BACKEND_ERROR", T0 + 2),
    ).toBe(true);

    expect(textColumn(db)).toEqual([null, null]);
    expect(store.get(failed.id)).toMatchObject({
      state: "failed",
      outcome: "uncertain",
      errorCode: "BACKEND_ERROR",
    });
    expect(store.claimSend(sent.id, T0 + 3)).toBeNull();
  });

  it("given a target refused as not approved, when the claim is released, then the same text is pending again with the same deadline", () => {
    const { store } = open();
    const row = store.create(entry());
    store.claimSend(row.id, T0 + 1);

    expect(store.releaseSend(row.id, TEAMS_REPLY_OUTCOMES.notApproved)).toBe(true);

    expect(store.get(row.id)).toMatchObject({
      state: "pending",
      draftText: DRAFT,
      expiresAt: T0 + TTL,
      outcome: "target_not_approved",
    });
    expect(store.claimSend(row.id, T0 + 5)).toBe(DRAFT);
  });

  it("given a pending draft, when it is declined or expires, then the text is erased and it can never be claimed", () => {
    const { db, store } = open();
    const declined = store.create(entry());
    const expired = store.create(entry({ cardMessageId: "3EB0CARD2" }));

    expect(store.closePending(declined.id, "cancelled", TEAMS_REPLY_OUTCOMES.declined, T0 + 1)).toBe(true);
    expect(store.closePending(expired.id, "expired", TEAMS_REPLY_OUTCOMES.expired, T0 + TTL)).toBe(true);
    expect(store.closePending(expired.id, "cancelled", TEAMS_REPLY_OUTCOMES.declined, T0 + TTL)).toBe(false);

    expect(textColumn(db)).toEqual([null, null]);
    expect(store.claimSend(declined.id, T0 + 2)).toBeNull();
  });

  it("given a daemon that stopped in the middle of a send, when a new store opens the same file, then the send is closed as interrupted and never claimed again", () => {
    const first = open();
    const row = first.store.create(entry());
    first.store.claimSend(row.id, T0 + 1);
    first.db.close();

    const second = open();
    const closed = second.store.interruptedSends(T0 + 2);

    expect(closed.map((r) => r.id)).toEqual([row.id]);
    expect(second.store.get(row.id)).toMatchObject({
      state: "failed",
      outcome: "interrupted",
      draftText: null,
    });
    expect(second.store.claimSend(row.id, T0 + 3)).toBeNull();
    expect(second.store.interruptedSends(T0 + 4)).toEqual([]);
  });

  it("given a pending draft, when the daemon restarts over the same file, then the draft and its card id are still there", () => {
    const first = open();
    const row = first.store.create(entry());
    first.store.markCardSent(row.id, T0 + 500);
    first.db.close();

    const second = open();

    expect(second.store.pending(T0 + 1)).toMatchObject([
      { id: row.id, cardMessageId: "3EB0CARD1", cardSentAt: T0 + 500, draftText: DRAFT },
    ]);
  });

  it("given the migration, when it runs twice, then the table exists once and keeps its rows", () => {
    const { db, store } = open();
    store.create(entry());

    watchTeamsReplyMigration.up(db);
    watchTeamsReplyMigration.up(db);

    expect(db.prepare("SELECT COUNT(*) AS n FROM watch_teams_replies").get()?.n).toBe(1);
  });
});
