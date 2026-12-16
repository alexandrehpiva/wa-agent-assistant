/**
 * Deletion of the temporary secret messages: scheduled, persisted (ids and times only), resumed after a restart,
 * retried, and alerted when it cannot be done. Real `SqliteStore` on disk for the restart; fake clock and driver.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createEphemeralSecretReaper,
  createEphemeralSecretSender,
  type EphemeralSecretAuditEvent,
  type EphemeralSecretReaper,
} from "../../src/service/ephemeral-secret-reaper.js";
import { SqliteStore } from "../../src/store/sqlite-store.js";
import { FakeClock } from "../helpers/fake-clock.js";

const CHAT = "5511900000000@s.whatsapp.net";
let dir: string;
const stores: SqliteStore[] = [];
const reapers: EphemeralSecretReaper[] = [];
function freshDir(): string {
  dir = mkdtempSync(join(tmpdir(), "wa-ephemeral-"));
  return dir;
}
afterEach(() => {
  for (const reaper of reapers.splice(0)) reaper.dispose();
  for (const store of stores.splice(0)) store.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function openStore(path: string): SqliteStore {
  const store = new SqliteStore(path);
  stores.push(store);
  return store;
}

interface Rig {
  clock: FakeClock;
  revoked: string[];
  notices: string[];
  audit: EphemeralSecretAuditEvent[];
  failRevoke: { value: boolean };
  failNotice: { value: boolean };
  reaper: EphemeralSecretReaper;
}

function rig(store: SqliteStore, clock = new FakeClock(), retryDelaysMs: readonly number[] = [10, 20]): Rig {
  const revoked: string[] = [];
  const notices: string[] = [];
  const audit: EphemeralSecretAuditEvent[] = [];
  const failRevoke = { value: false };
  const failNotice = { value: false };
  const reaper = createEphemeralSecretReaper({
    ledger: store,
    clock,
    retryDelaysMs,
    revoke: async (id) => {
      if (failRevoke.value) throw new Error("not connected");
      revoked.push(id);
    },
    notifyOwner: async (text) => {
      if (failNotice.value) throw new Error("not connected");
      notices.push(text);
    },
    audit: (event) => audit.push(event),
  });
  reapers.push(reaper);
  return { clock, revoked, notices, audit, failRevoke, failNotice, reaper };
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function record(store: SqliteStore, clock: FakeClock, id: string, ttlMs: number) {
  const entry = {
    chatJid: CHAT,
    messageId: id,
    sessionId: "sess-1",
    createdAt: clock.now(),
    expiresAt: clock.now() + ttlMs,
  };
  store.recordEphemeralSecret(entry);
  return store.getEphemeralSecret(CHAT, id) as NonNullable<ReturnType<SqliteStore["getEphemeralSecret"]>>;
}

describe("ephemeral secret reaper", () => {
  it("Given a scheduled message, when the ttl passes, then it is deleted for everyone and the ledger says deleted", async () => {
    const store = openStore(":memory:");
    const r = rig(store);
    r.reaper.schedule(record(store, r.clock, "M1", 120_000));

    r.clock.advance(119_999);
    await settle();
    expect(r.revoked).toEqual([]);
    r.clock.advance(1);
    await settle();

    expect(r.revoked).toEqual(["M1"]);
    expect(store.getEphemeralSecret(CHAT, "M1")).toMatchObject({ state: "deleted", attempts: 1 });
    expect(r.audit).toEqual([{ event: "secret_link_deleted", sessionId: "sess-1", attempts: 1 }]);
  });

  it("Given a pending deletion, when the daemon restarts, then the new process re-arms it from the ledger and deletes it on time", async () => {
    const path = join(freshDir(), "wa.sqlite");
    const clock = new FakeClock();
    const first = openStore(path);
    const a = rig(first, clock);
    a.reaper.schedule(record(first, clock, "M2", 120_000));
    clock.advance(30_000);

    // restart: the first process and its timers are gone, only the database file survives
    a.reaper.dispose();
    first.close();
    stores.splice(stores.indexOf(first), 1);
    const second = openStore(path);
    const b = rig(second, clock);
    expect(b.reaper.pendingCount()).toBe(0);
    b.reaper.resume();
    expect(b.reaper.pendingCount()).toBe(1);

    clock.advance(89_999);
    await settle();
    expect(b.revoked).toEqual([]);
    clock.advance(1);
    await settle();
    expect(b.revoked).toEqual(["M2"]);
    expect(a.revoked).toEqual([]);
    expect(second.getEphemeralSecret(CHAT, "M2")?.state).toBe("deleted");
  });

  it("Given a message already overdue at restart, when resuming, then it is deleted at once", async () => {
    const path = join(freshDir(), "wa.sqlite");
    const clock = new FakeClock();
    const first = openStore(path);
    record(first, clock, "M3", 60_000);
    first.close();
    stores.splice(stores.indexOf(first), 1);

    clock.advance(10 * 60_000);
    const second = openStore(path);
    const r = rig(second, clock);
    r.reaper.resume();
    // zero wait: due on the very next tick (the fake clock needs an explicit advance to fire it)
    r.clock.advance(0);
    await settle();

    expect(r.revoked).toEqual(["M3"]);
  });

  it("Given a failing deletion, when retried, then it succeeds on a later attempt with the attempts counted", async () => {
    const store = openStore(":memory:");
    const r = rig(store);
    r.failRevoke.value = true;
    r.reaper.schedule(record(store, r.clock, "M4", 1_000));

    r.clock.advance(1_000);
    await settle();
    expect(store.getEphemeralSecret(CHAT, "M4")).toMatchObject({ state: "pending", attempts: 1 });
    r.failRevoke.value = false;
    r.clock.advance(10);
    await settle();

    expect(r.revoked).toEqual(["M4"]);
    expect(store.getEphemeralSecret(CHAT, "M4")).toMatchObject({ state: "deleted", attempts: 2 });
    expect(r.audit.map((e) => e.event)).toEqual(["secret_link_delete_failed", "secret_link_deleted"]);
  });

  it("Given the attempts exhausted, when the last one fails, then the audit has an alert and the owner is told without the secret", async () => {
    const store = openStore(":memory:");
    const r = rig(store);
    r.failRevoke.value = true;
    r.reaper.schedule(record(store, r.clock, "M5", 1_000));

    for (const step of [1_000, 10, 20]) {
      r.clock.advance(step);
      await settle();
    }

    expect(r.revoked).toEqual([]);
    expect(store.getEphemeralSecret(CHAT, "M5")).toMatchObject({
      state: "failed",
      attempts: 3,
      ownerNotified: true,
    });
    expect(r.audit).toEqual([
      { event: "secret_link_delete_failed", sessionId: "sess-1", attempts: 1, final: false },
      { event: "secret_link_delete_failed", sessionId: "sess-1", attempts: 2, final: false },
      { event: "secret_link_delete_failed", sessionId: "sess-1", attempts: 3, final: true },
      { event: "secret_link_owner_notified", sessionId: "sess-1" },
    ]);
    expect(r.notices).toHaveLength(1);
    expect(r.notices[0]).toMatch(/delete|apag/i);
  });

  it("Given the owner notice failing too, when WhatsApp is back and the daemon resumes, then the notice is sent once", async () => {
    const store = openStore(":memory:");
    const r = rig(store, new FakeClock(), [10]);
    r.failRevoke.value = true;
    r.failNotice.value = true;
    r.reaper.schedule(record(store, r.clock, "M6", 1_000));
    r.clock.advance(1_000);
    await settle();
    r.clock.advance(10);
    await settle();
    expect(store.getEphemeralSecret(CHAT, "M6")).toMatchObject({ state: "failed", ownerNotified: false });

    r.failNotice.value = false;
    r.reaper.resume({ retryNow: true });
    await settle();
    r.reaper.resume({ retryNow: true });
    await settle();

    expect(r.notices).toHaveLength(1);
    expect(store.getEphemeralSecret(CHAT, "M6")?.ownerNotified).toBe(true);
  });

  it("Given a message not yet expired, when resuming right after reconnecting, then it is NOT deleted early", async () => {
    const store = openStore(":memory:");
    const r = rig(store);
    r.reaper.schedule(record(store, r.clock, "M7", 120_000));
    r.reaper.resume({ retryNow: true });
    r.clock.advance(60_000);
    await settle();
    expect(r.revoked).toEqual([]);
  });

  it("Given old finished rows, when resuming, then rows deleted long ago are forgotten and open ones stay", async () => {
    const store = openStore(":memory:");
    const r = rig(store);
    record(store, r.clock, "OLD", 1_000);
    store.updateEphemeralSecret(CHAT, "OLD", { state: "deleted", attempts: 1, nextAttemptAt: null });
    r.clock.advance(31 * 86_400_000);
    record(store, r.clock, "LIVE", 60_000);

    r.reaper.resume();

    expect(store.hasEphemeralSecret(CHAT, "OLD")).toBe(false);
    expect(store.hasEphemeralSecret(CHAT, "LIVE")).toBe(true);
  });

  it("Given the ledger table, when inspecting its columns, then there is no column that could hold the text", () => {
    const store = openStore(":memory:");
    const db = (store as unknown as { db: { prepare(sql: string): { all(): { name: string }[] } } }).db;
    expect(
      db
        .prepare("PRAGMA table_info(ephemeral_secrets)")
        .all()
        .map((c) => c.name),
    ).toEqual([
      "chat_jid",
      "message_id",
      "session_id",
      "created_at",
      "expires_at",
      "state",
      "attempts",
      "next_attempt_at",
      "owner_notified",
    ]);
  });
});

describe("ephemeral secret sender", () => {
  it("Given a send that fails after the row was written, when it throws, then the deletion is still armed and the error goes back", async () => {
    const store = openStore(":memory:");
    const clock = new FakeClock();
    const r = rig(store, clock);
    const send = createEphemeralSecretSender({
      wa: {
        selfJid: () => CHAT,
        sendSelfEphemeralText: async (input) => {
          store.recordEphemeralSecret({
            chatJid: CHAT,
            messageId: input.messageId,
            sessionId: input.sessionId,
            createdAt: clock.now(),
            expiresAt: input.expiresAt,
          });
          throw new Error("socket closed");
        },
      },
      ledger: store,
      reaper: r.reaper,
      clock,
      newMessageId: () => "3EB0X1",
    });

    await expect(send({ text: "x", ttlMs: 5_000, sessionId: "sess-1" })).rejects.toThrow("socket closed");
    expect(r.reaper.pendingCount()).toBe(1);
    clock.advance(5_000);
    await settle();
    expect(r.revoked).toEqual(["3EB0X1"]);
  });

  it("Given a dry run, when sending, then no deletion is armed", async () => {
    const store = openStore(":memory:");
    const clock = new FakeClock();
    const r = rig(store, clock);
    const send = createEphemeralSecretSender({
      wa: {
        selfJid: () => CHAT,
        sendSelfEphemeralText: async (input) => ({ id: input.messageId, outcome: "dry_run" }),
      },
      ledger: store,
      reaper: r.reaper,
      clock,
      newMessageId: () => "3EB0X2",
    });
    expect(await send({ text: "x", ttlMs: 5_000, sessionId: "s" })).toMatchObject({ outcome: "dry_run" });
    expect(r.reaper.pendingCount()).toBe(0);
  });
});
