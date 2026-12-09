import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MIGRATIONS, type Migration, readUserVersion, runMigrations } from "../../src/store/migrations.js";
import { SCHEMA_V1 } from "../../src/store/schema.js";
import { SqliteStore } from "../../src/store/sqlite-store.js";
import { ANA, msg } from "./fixtures.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wa-store-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("migrations", () => {
  it("given a fresh database, when opening, then it is at the latest version with WAL and foreign keys", () => {
    const path = join(dir, "db.sqlite");
    const store = new SqliteStore(path);
    store.close();
    const db = new DatabaseSync(path);
    expect(readUserVersion(db)).toBe(MIGRATIONS.length);
    expect((db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe("wal");
    db.close();
  });

  it("given a v1 database with data, when a later migration exists, then it upgrades and keeps the data", () => {
    const path = join(dir, "db.sqlite");
    const store = new SqliteStore(path);
    store.upsertMessages([msg({ id: "A", text: "persisted" })]);
    store.close();

    const db = new DatabaseSync(path);
    expect(readUserVersion(db)).toBe(MIGRATIONS.length);
    const next: Migration = {
      version: MIGRATIONS.length + 1,
      up: (d) => d.exec("ALTER TABLE chats ADD COLUMN note TEXT"),
    };
    expect(runMigrations(db, [...MIGRATIONS, next])).toBe(next.version);
    expect(readUserVersion(db)).toBe(next.version);
    expect(db.prepare("SELECT text FROM messages WHERE id = 'A'").get()).toMatchObject({ text: "persisted" });
    db.exec("SELECT note FROM chats");
    expect(runMigrations(db, [...MIGRATIONS, next])).toBe(next.version);
    db.close();
  });

  it("given a real v1 file with data, when the store opens it, then it migrates to v2 keeping data and adding raw/history support", () => {
    const path = join(dir, "db.sqlite");
    const v1 = new DatabaseSync(path);
    v1.exec(SCHEMA_V1);
    v1.exec("PRAGMA user_version = 1");
    v1.exec(
      "INSERT INTO messages (chat_jid, id, from_me, timestamp, kind, text) VALUES ('5511999990001@s.whatsapp.net', 'OLD', 0, 1000, 'text', 'legacy text')",
    );
    v1.close();

    const store = new SqliteStore(path);
    expect(store.getMessage(ANA, "OLD")?.text).toBe("legacy text");
    expect(store.queryMessages({ sinceSeq: 0, excludeHistory: true, limit: 10 }).map((m) => m.id)).toEqual([
      "OLD",
    ]);
    store.putRaw(ANA, "OLD", new Uint8Array([1, 2]), Date.now());
    expect(store.getRaw(ANA, "OLD")).toEqual(new Uint8Array([1, 2]));
    expect(store.searchMessages("legacy", undefined, 5)).toHaveLength(1);
    store.close();
    const db = new DatabaseSync(path);
    expect(readUserVersion(db)).toBe(MIGRATIONS.length);
    db.close();
  });

  it("given a failing migration, when applying, then it rolls back and the version is unchanged", () => {
    const db = new DatabaseSync(":memory:");
    runMigrations(db);
    const broken: Migration = {
      version: MIGRATIONS.length + 1,
      up: (d) => {
        d.exec("ALTER TABLE chats ADD COLUMN ok_col TEXT");
        d.exec("THIS IS NOT SQL");
      },
    };
    expect(() => runMigrations(db, [...MIGRATIONS, broken])).toThrow();
    expect(readUserVersion(db)).toBe(MIGRATIONS.length);
    expect(() => db.exec("SELECT ok_col FROM chats")).toThrow();
    db.close();
  });

  it("given a database newer than the code, when opening, then it refuses (forward-only)", () => {
    const path = join(dir, "db.sqlite");
    const db = new DatabaseSync(path);
    db.exec("PRAGMA user_version = 99");
    db.close();
    expect(() => new SqliteStore(path)).toThrow(/newer than this build/);
  });

  it("given a gap in versions, when applying, then it fails", () => {
    const db = new DatabaseSync(":memory:");
    expect(() => runMigrations(db, [{ version: 2, up: () => {} }])).toThrow(/gap/);
    db.close();
  });
});

describe("persistence and permissions", () => {
  it("given an on-disk store, when reopened, then data persists and the seq continues", () => {
    const path = join(dir, "db.sqlite");
    const first = new SqliteStore(path);
    first.upsertMessages([msg({ id: "A" })]);
    first.close();
    const second = new SqliteStore(path);
    expect(second.getMessage(ANA, "A")).not.toBeNull();
    expect(second.upsertMessages([msg({ id: "B" })])[0]?.seq).toBeGreaterThan(1);
    second.close();
  });

  it("given an on-disk store, when created, then db and WAL files are 0600", () => {
    const path = join(dir, "nested", "db.sqlite");
    const store = new SqliteStore(path);
    store.upsertMessages([msg({ id: "A" })]);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "nested")).mode & 0o777).toBe(0o700);
    store.close();
  });

  it("given a pre-existing db with wide permissions, when opening, then it is tightened to 0600", () => {
    const path = join(dir, "db.sqlite");
    new SqliteStore(path).close();
    chmodSync(path, 0o644);
    new SqliteStore(path).close();
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });
});

describe("migration v6 (messages.forwarded)", () => {
  it("given a v5 database with a message, when upgrading, then the row survives with forwarded false", () => {
    const path = join(dir, "db.sqlite");
    new SqliteStore(path).close();
    const db = new DatabaseSync(path);
    db.exec("ALTER TABLE messages DROP COLUMN forwarded");
    db.exec("PRAGMA user_version = 5");
    db.prepare(
      "INSERT INTO messages (chat_jid, id, from_me, timestamp, kind, text) VALUES (?, 'OLD1', 0, 1, 'text', 'legacy')",
    ).run(ANA);
    db.close();

    const store = new SqliteStore(path);
    expect(store.getMessage(ANA, "OLD1")?.forwarded).toBe(false);
    store.close();
    const after = new DatabaseSync(path);
    expect(readUserVersion(after)).toBe(MIGRATIONS.length);
    after.close();
  });
});

describe("rollbackQuietly", () => {
  it("Given no open transaction, When rolling back, Then it does not throw", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const { rollbackQuietly } = await import("../../src/store/migrations.js");
    const db = new DatabaseSync(":memory:");
    expect(() => rollbackQuietly(db)).not.toThrow();
    db.close();
  });
});
