import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MIGRATIONS, readUserVersion } from "../../src/store/migrations.js";
import { SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4, SCHEMA_V5, SCHEMA_V6 } from "../../src/store/schema.js";
import { SqliteStore } from "../../src/store/sqlite-store.js";
import { ANA, BRUNO, msg } from "./fixtures.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wa-scrubs-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("secret_scrubs (schema v7)", () => {
  it("given a v6 database with data, when the store opens it, then it migrates to v7 keeping the data and adding the table", () => {
    const path = join(dir, "db.sqlite");
    const old = new DatabaseSync(path);
    for (const sql of [SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4, SCHEMA_V5, SCHEMA_V6]) old.exec(sql);
    old.exec("PRAGMA user_version = 6");
    old.exec(
      "INSERT INTO messages (chat_jid, id, from_me, timestamp, kind, text) VALUES ('5511999990001@s.whatsapp.net', 'OLD', 0, 1000, 'text', 'legacy')",
    );
    old.close();

    const store = new SqliteStore(path);
    expect(store.getMessage(ANA, "OLD")?.text).toBe("legacy");
    expect(store.recordSecretScrub(ANA, "S1", 5)).toBe(true);
    store.close();
    const db = new DatabaseSync(path);
    expect(readUserVersion(db)).toBe(MIGRATIONS.length);
    expect(MIGRATIONS.length).toBeGreaterThanOrEqual(7);
    db.close();
  });

  it("given a recorded id, when recording it again, then it is ignored and the state is kept", () => {
    const store = new SqliteStore(":memory:");
    expect(store.recordSecretScrub(ANA, "S1", 5)).toBe(true);
    store.updateSecretScrub(ANA, "S1", { state: "revoked", attempts: 2, nextAttemptAt: null });
    expect(store.recordSecretScrub(ANA, "S1", 99)).toBe(false);
    expect(store.getSecretScrub(ANA, "S1")).toEqual({
      chatJid: ANA,
      messageId: "S1",
      receivedAt: 5,
      state: "revoked",
      attempts: 2,
      nextAttemptAt: null,
    });
  });

  it("given rows in several states, when listing pending, then only pending ones come back in arrival order", () => {
    const store = new SqliteStore(":memory:");
    store.recordSecretScrub(ANA, "B", 20);
    store.recordSecretScrub(ANA, "A", 10);
    store.recordSecretScrub(ANA, "C", 30);
    store.updateSecretScrub(ANA, "C", { state: "failed", attempts: 7, nextAttemptAt: null });
    expect(store.listPendingSecretScrubs().map((r) => r.messageId)).toEqual(["A", "B"]);
  });

  it("given the table, when inspecting its columns, then it holds only ids and state (no text column)", () => {
    const store = new SqliteStore(":memory:");
    store.recordSecretScrub(ANA, "S1", 1);
    const db = (store as unknown as { db: DatabaseSync }).db;
    const columns = (db.prepare("PRAGMA table_info(secret_scrubs)").all() as { name: string }[]).map(
      (c) => c.name,
    );
    expect(columns).toEqual([
      "chat_jid",
      "message_id",
      "received_at",
      "state",
      "attempts",
      "next_attempt_at",
    ]);
  });
});

describe("purgeMessage", () => {
  it("given a stored message with FTS, raw, reaction and preview, when purged, then all of it is gone and the preview falls back to the previous message", () => {
    const store = new SqliteStore(":memory:");
    store.upsertMessages([
      msg({ id: "KEEP", text: "keep me", timestamp: 1_000 }),
      msg({ id: "GONE", text: "uniquecanaryword", timestamp: 2_000 }),
    ]);
    store.upsertChats([
      { jid: ANA, kind: "user", lastMessageAt: 2_000, lastMessagePreview: "uniquecanaryword" },
    ]);
    store.putRaw(ANA, "GONE", new Uint8Array([1, 2, 3]), Date.now());
    store.applyReaction(ANA, "GONE", BRUNO, "👍");

    store.purgeMessage(ANA, "GONE");

    expect(store.getMessage(ANA, "GONE")).toBeNull();
    expect(store.searchMessages("uniquecanaryword", undefined, 5)).toEqual([]);
    expect(store.getRaw(ANA, "GONE")).toBeNull();
    expect(store.getChat(ANA)).toMatchObject({ lastMessageAt: 1_000, lastMessagePreview: "keep me" });
    expect(store.getMessage(ANA, "KEEP")?.text).toBe("keep me");
  });

  it("given the only message of a chat, when purged, then the preview is cleared", () => {
    const store = new SqliteStore(":memory:");
    store.upsertMessages([msg({ id: "ONLY", text: "solo", timestamp: 1_000 })]);
    store.upsertChats([{ jid: ANA, kind: "user", lastMessageAt: 1_000, lastMessagePreview: "solo" }]);
    store.purgeMessage(ANA, "ONLY");
    expect(store.getChat(ANA)).toMatchObject({ lastMessageAt: null, lastMessagePreview: null });
  });

  it("given an unknown message, when purged, then nothing throws and nothing changes", () => {
    const store = new SqliteStore(":memory:");
    store.upsertMessages([msg({ id: "A", text: "x" })]);
    expect(() => store.purgeMessage(ANA, "NOPE")).not.toThrow();
    expect(store.getMessage(ANA, "A")?.text).toBe("x");
  });
});
