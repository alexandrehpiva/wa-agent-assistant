import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CachedDbKeyProvider,
  DbPurpose,
  generateDbKey,
  NO_DB_KEY,
  staticDbKey,
} from "../../src/core/db-key.js";
import {
  DbDriverName,
  DbFileState,
  DbKeyMismatchError,
  DbLockedError,
  inspectDbFile,
  openDatabase,
} from "../../src/store/db-driver.js";
import { SqliteStore } from "../../src/store/sqlite-store.js";
import { FakeDbKeyStore } from "../helpers/fake-db-keychain.js";
import { ANA, msg } from "./fixtures.js";

const SECRET_WORD = "pagamentosigiloso";

let dir: string;
beforeEach(() => {
  // These tests exercise the cipher: they do not depend on the environment WA_DB_DRIVER.
  vi.stubEnv("WA_DB_DRIVER", "sqlite3mc");
  dir = mkdtempSync(join(tmpdir(), "wa-db-driver-"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const hashOf = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");

function seedPlain(path: string): void {
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT)");
  db.prepare("INSERT INTO t (body) VALUES (?)").run(SECRET_WORD);
  db.close();
}

function seedEncrypted(path: string, master: Uint8Array): void {
  const db = openDatabase(path, { purpose: DbPurpose.Agent, keyProvider: staticDbKey(master) });
  db.exec("CREATE TABLE t (x)");
  db.close();
  expect(inspectDbFile(path)).toBe(DbFileState.Encrypted);
}

describe("database driver with encryption", () => {
  it("Given a plain-text database made by node:sqlite, When it is opened with a key available, Then it opens as plain text and stays plain text", () => {
    const path = join(dir, "plain.sqlite");
    seedPlain(path);
    const db = openDatabase(path, { purpose: DbPurpose.Messages, keyProvider: staticDbKey(generateDbKey()) });
    expect(db.prepare("SELECT body FROM t").get()).toEqual({ body: SECRET_WORD });
    db.close();
    expect(inspectDbFile(path)).toBe(DbFileState.Plaintext);
  });

  it("Given a key, When a new database is created and written, Then the file and its WAL hold no plain text and node:sqlite cannot read it", () => {
    const path = join(dir, "new.sqlite");
    const keys = staticDbKey(generateDbKey());
    const db = openDatabase(path, { purpose: DbPurpose.Messages, keyProvider: keys });
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT)");
    db.prepare("INSERT INTO t (body) VALUES (?)").run(SECRET_WORD);
    const wal = readFileSync(`${path}-wal`);
    expect(wal.includes(Buffer.from(SECRET_WORD))).toBe(false);
    db.close();
    expect(inspectDbFile(path)).toBe(DbFileState.Encrypted);
    expect(readFileSync(path).includes(Buffer.from(SECRET_WORD))).toBe(false);
    expect(() => new DatabaseSync(path).prepare("SELECT count(*) FROM sqlite_master").get()).toThrow();
    const again = openDatabase(path, { purpose: DbPurpose.Messages, keyProvider: keys });
    expect(again.prepare("SELECT body FROM t").get()).toEqual({ body: SECRET_WORD });
    again.close();
  });

  it("Given an encrypted database, When it is opened without a key, with another key or with another purpose, Then it fails closed and the file is unchanged", () => {
    const path = join(dir, "enc.sqlite");
    const master = generateDbKey();
    const db = openDatabase(path, { purpose: DbPurpose.Agent, keyProvider: staticDbKey(master) });
    db.exec("CREATE TABLE t (x)");
    db.close();
    const before = hashOf(path);
    expect(() => openDatabase(path, { purpose: DbPurpose.Agent, keyProvider: NO_DB_KEY })).toThrow(
      DbLockedError,
    );
    expect(() =>
      openDatabase(path, { purpose: DbPurpose.Agent, keyProvider: staticDbKey(generateDbKey()) }),
    ).toThrow(DbKeyMismatchError);
    expect(() =>
      openDatabase(path, { purpose: DbPurpose.Messages, keyProvider: staticDbKey(master) }),
    ).toThrow(DbKeyMismatchError);
    expect(hashOf(path)).toBe(before);
  });

  it("Given a locked Keychain, When an encrypted database is opened, Then the error says the Keychain is unavailable and carries no key", () => {
    const path = join(dir, "enc.sqlite");
    const master = generateDbKey();
    seedEncrypted(path, master);
    const store = new FakeDbKeyStore(master);
    store.failReadStatus = 36;
    try {
      openDatabase(path, { purpose: DbPurpose.Agent, keyProvider: new CachedDbKeyProvider(store) });
      expect.unreachable("should throw");
    } catch (error) {
      expect(error).toBeInstanceOf(DbLockedError);
      expect((error as DbLockedError).reason).toBe("keychain_error");
      expect((error as Error).message).not.toContain(master.toString("hex"));
    }
  });

  it("Given WA_DB_DRIVER=node, When an encrypted database is opened, Then it refuses instead of treating it as a new file", () => {
    const path = join(dir, "enc.sqlite");
    seedEncrypted(path, generateDbKey());
    expect(() => openDatabase(path, { purpose: DbPurpose.Agent, driver: DbDriverName.Node })).toThrow(
      /WA_DB_DRIVER/,
    );
  });

  it("Given the cipher driver, When statements use node:sqlite habits, Then the semantics match (missing named = NULL, unknown named fails, get on a write, BLOB as Uint8Array, undefined fails)", () => {
    const db = openDatabase(":memory:", { purpose: DbPurpose.Messages });
    db.exec("CREATE TABLE t (a, b)");
    db.prepare("INSERT INTO t VALUES (:a, :b)").run({ a: 1 });
    expect(db.prepare("SELECT a, b FROM t").get()).toEqual({ a: 1, b: null });
    expect(() => db.prepare("INSERT INTO t VALUES (:a, :b)").run({ a: 1, c: 2 })).toThrow(/Unknown named/);
    expect(db.prepare("INSERT INTO t VALUES (3, 4)").get()).toBeUndefined();
    expect(db.prepare("INSERT INTO t VALUES (5, 6)").all()).toEqual([]);
    db.prepare("INSERT INTO t VALUES (?, ?)").run(new Uint8Array([7, 8]), "x");
    const blob = db.prepare("SELECT a FROM t WHERE b = 'x'").get()?.a;
    expect(blob).toBeInstanceOf(Uint8Array);
    expect(Buffer.isBuffer(blob)).toBe(false);
    expect(() => db.prepare("INSERT INTO t VALUES (?, ?)").run(undefined as never, 1)).toThrow(
      /cannot be bound/,
    );
    expect(db.isTransaction).toBe(false);
    db.exec("BEGIN");
    expect(db.isTransaction).toBe(true);
    db.exec("ROLLBACK");
    db.close();
    expect(db.isOpen).toBe(false);
  });

  it("Given a key, When the message store runs on an encrypted file, Then messages and full-text search work and the file is encrypted", () => {
    const path = join(dir, "db.sqlite");
    const keys = staticDbKey(generateDbKey());
    const store = new SqliteStore(path, { keyProvider: keys });
    store.upsertMessages([msg({ id: "M1", chatJid: ANA, text: `o ${SECRET_WORD} chegou`, timestamp: 1 })]);
    expect(store.searchMessages(SECRET_WORD, undefined, 10).map((m) => m.id)).toEqual(["M1"]);
    store.close();
    expect(inspectDbFile(path)).toBe(DbFileState.Encrypted);
    const reopened = new SqliteStore(path, { keyProvider: keys });
    expect(reopened.searchMessages(SECRET_WORD, undefined, 10)).toHaveLength(1);
    reopened.close();
    expect(() => new SqliteStore(path)).toThrow(DbLockedError);
  });

  it("Given a file that is not empty and not SQLite, When inspected, Then it counts as encrypted (never as a new database)", () => {
    const path = join(dir, "junk.sqlite");
    writeFileSync(path, Buffer.from("not a database at all, just bytes"));
    expect(inspectDbFile(path)).toBe(DbFileState.Encrypted);
    expect(inspectDbFile(join(dir, "absent.sqlite"))).toBe(DbFileState.Missing);
    writeFileSync(join(dir, "empty.sqlite"), "");
    expect(inspectDbFile(join(dir, "empty.sqlite"))).toBe(DbFileState.Empty);
  });
});
