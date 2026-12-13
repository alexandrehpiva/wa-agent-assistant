import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MIGRATIONS, readUserVersion } from "../../src/store/migrations.js";
import {
  SCHEMA_V1,
  SCHEMA_V2,
  SCHEMA_V3,
  SCHEMA_V4,
  SCHEMA_V5,
  SCHEMA_V6,
  SCHEMA_V7,
  SCHEMA_V8,
} from "../../src/store/schema.js";
import { SqliteStore } from "../../src/store/sqlite-store.js";
import { ANA, BRUNO } from "./fixtures.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wa-ephemeral-store-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const entry = (messageId: string, expiresAt = 1_000) => ({
  chatJid: ANA,
  messageId,
  sessionId: "sess-1",
  createdAt: 10,
  expiresAt,
});

describe("ephemeral_secrets (schema v8)", () => {
  it("Given a v7 database with data, when the store opens it, then it migrates to v8 keeping the data and adding the table", () => {
    const path = join(dir, "db.sqlite");
    const old = new DatabaseSync(path);
    for (const sql of [SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4, SCHEMA_V5, SCHEMA_V6, SCHEMA_V7])
      old.exec(sql);
    old.exec("PRAGMA user_version = 7");
    old.exec(
      "INSERT INTO messages (chat_jid, id, from_me, timestamp, kind, text) VALUES ('5511999990001@s.whatsapp.net', 'OLD', 0, 1000, 'text', 'legacy')",
    );
    old.close();

    const store = new SqliteStore(path);
    expect(store.getMessage(ANA, "OLD")?.text).toBe("legacy");
    expect(store.recordEphemeralSecret(entry("E1"))).toBe(true);
    store.close();
    const db = new DatabaseSync(path);
    expect(readUserVersion(db)).toBe(MIGRATIONS.length);
    expect(MIGRATIONS.length).toBeGreaterThanOrEqual(8);
    db.close();
  });

  it("Given a database already at v8 from the secret-link build, when this build opens it, then it keeps the version, the pending row and the data", () => {
    // The installed copy was compiled from the secret-link work on 0.2.0 and applied v8 already. Version 8
    // must therefore stay the `ephemeral_secrets` migration: moving it would skip or re-run a step there.
    const path = join(dir, "db.sqlite");
    const old = new DatabaseSync(path);
    for (const sql of [
      SCHEMA_V1,
      SCHEMA_V2,
      SCHEMA_V3,
      SCHEMA_V4,
      SCHEMA_V5,
      SCHEMA_V6,
      SCHEMA_V7,
      SCHEMA_V8,
    ])
      old.exec(sql);
    old.exec("PRAGMA user_version = 8");
    old.exec(
      "INSERT INTO messages (chat_jid, id, from_me, timestamp, kind, text) VALUES ('5511999990001@s.whatsapp.net', 'OLD', 0, 1000, 'text', 'legacy')",
    );
    old.exec(
      "INSERT INTO ephemeral_secrets (chat_jid, message_id, session_id, created_at, expires_at) VALUES ('5511999990001@s.whatsapp.net', 'PENDING1', 'sess-1', 10, 2000)",
    );
    old.close();

    const store = new SqliteStore(path);
    expect(store.getMessage(ANA, "OLD")?.text).toBe("legacy");
    expect(store.getEphemeralSecret(ANA, "PENDING1")).toMatchObject({ state: "pending", expiresAt: 2000 });
    expect(store.listOpenEphemeralSecrets().map((row) => row.messageId)).toEqual(["PENDING1"]);
    store.close();
    const db = new DatabaseSync(path);
    expect(readUserVersion(db)).toBe(MIGRATIONS.length);
    db.close();
  });

  it("Given the migration list, then version 8 is the ephemeral_secrets table", () => {
    const eight = MIGRATIONS.find((migration) => migration.version === 8);
    const db = new DatabaseSync(":memory:");
    eight?.up(db);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
      name: string;
    }[];
    expect(tables.map((table) => table.name)).toEqual(["ephemeral_secrets"]);
    db.close();
  });

  it("Given a recorded id, when recording it again, then it is ignored and the state is kept", () => {
    const store = new SqliteStore(":memory:");
    expect(store.recordEphemeralSecret(entry("E1", 500))).toBe(true);
    store.updateEphemeralSecret(ANA, "E1", { state: "deleted", attempts: 2, nextAttemptAt: null });
    expect(store.recordEphemeralSecret(entry("E1", 9_999))).toBe(false);
    expect(store.getEphemeralSecret(ANA, "E1")).toEqual({
      chatJid: ANA,
      messageId: "E1",
      sessionId: "sess-1",
      createdAt: 10,
      expiresAt: 500,
      state: "deleted",
      attempts: 2,
      nextAttemptAt: null,
      ownerNotified: false,
    });
  });

  it("Given ids in several chats, when asking whether one is ephemeral, then only the exact chat and id match", () => {
    const store = new SqliteStore(":memory:");
    store.recordEphemeralSecret(entry("E1"));
    expect(store.hasEphemeralSecret(ANA, "E1")).toBe(true);
    expect(store.hasEphemeralSecret(BRUNO, "E1")).toBe(false);
    expect(store.hasEphemeralSecret(ANA, "E2")).toBe(false);
  });

  it("Given rows in several states, when listing the open ones, then pending and failed-not-notified come back by expiry", () => {
    const store = new SqliteStore(":memory:");
    store.recordEphemeralSecret(entry("B", 20));
    store.recordEphemeralSecret(entry("A", 10));
    store.recordEphemeralSecret(entry("C", 30));
    store.recordEphemeralSecret(entry("D", 40));
    store.recordEphemeralSecret(entry("E", 50));
    store.updateEphemeralSecret(ANA, "C", { state: "deleted", attempts: 1, nextAttemptAt: null });
    store.updateEphemeralSecret(ANA, "D", { state: "failed", attempts: 7, nextAttemptAt: null });
    store.updateEphemeralSecret(ANA, "E", {
      state: "failed",
      attempts: 7,
      nextAttemptAt: null,
      ownerNotified: true,
    });
    expect(store.listOpenEphemeralSecrets().map((r) => r.messageId)).toEqual(["A", "B", "D"]);
  });

  it("Given old finished rows, when purging, then only finished ones older than the limit go", () => {
    const store = new SqliteStore(":memory:");
    store.recordEphemeralSecret(entry("OLD-DONE"));
    store.recordEphemeralSecret(entry("OLD-OPEN"));
    store.recordEphemeralSecret({ ...entry("NEW-DONE"), createdAt: 5_000 });
    store.updateEphemeralSecret(ANA, "OLD-DONE", { state: "deleted", attempts: 1, nextAttemptAt: null });
    store.updateEphemeralSecret(ANA, "NEW-DONE", { state: "deleted", attempts: 1, nextAttemptAt: null });

    expect(store.purgeEphemeralSecretsBefore(1_000)).toBe(1);
    expect(store.hasEphemeralSecret(ANA, "OLD-DONE")).toBe(false);
    expect(store.hasEphemeralSecret(ANA, "OLD-OPEN")).toBe(true);
    expect(store.hasEphemeralSecret(ANA, "NEW-DONE")).toBe(true);
  });
});
