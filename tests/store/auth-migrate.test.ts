import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SqliteAuthFileStore } from "../../src/core/auth-files.js";
import { DbPurpose, generateDbKey, NO_DB_KEY, staticDbKey } from "../../src/core/db-key.js";
import {
  AUTH_PLAIN_BACKUP_DIR,
  AuthMigrationError,
  authDigest,
  encryptAuthFolder,
  exportAuthToFolder,
  readAuthFolder,
} from "../../src/store/auth-migrate.js";
import { DbFileState, inspectDbFile, openDatabase } from "../../src/store/db-driver.js";
import { ConversionOutcome, type DaemonGuard } from "../../src/store/db-encrypt.js";
import { writeFakeAuthFolder } from "../helpers/fake-auth-folder.js";

let dir: string;
let authDir: string;
beforeEach(() => {
  vi.stubEnv("WA_DB_DRIVER", "sqlite3mc");
  dir = mkdtempSync(join(tmpdir(), "wa-auth-mig-"));
  authDir = join(dir, "auth");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function guard(state = { running: false, held: true }): DaemonGuard {
  return {
    assertStopped: async () => {
      if (state.running) throw new Error("The daemon is running.");
    },
    hold: async () => ({ stillHeld: async () => state.held, release: async () => undefined }),
  };
}

const authDbPath = () => join(dir, "auth.sqlite");

describe("wa db auth encrypt / rollback", () => {
  it("Given a session folder written by Baileys, When encrypted, Then auth.sqlite holds every file with the exact name and bytes, is encrypted, and the folder moves to auth.plain-pre-cripto", async () => {
    await writeFakeAuthFolder(authDir);
    const source = readAuthFolder(authDir);
    expect(source.length).toBeGreaterThan(40);
    expect(source.some((f) => f.name.includes("::") === false && f.name.includes("--"))).toBe(true);
    const keys = staticDbKey(generateDbKey());

    const report = await encryptAuthFolder({ stateDir: dir, keyProvider: keys, guard: guard() });

    expect(report.outcome).toBe(ConversionOutcome.Converted);
    expect(report.files).toBe(source.length);
    expect(report.digest).toBe(authDigest(source));
    expect(inspectDbFile(authDbPath())).toBe(DbFileState.Encrypted);
    expect(readFileSync(authDbPath()).includes(Buffer.from("registered"))).toBe(false);
    expect(statSync(authDbPath()).mode & 0o777).toBe(0o600);
    expect(readdirSync(authDir)).toEqual([]);
    expect(authDigest(readAuthFolder(join(dir, AUTH_PLAIN_BACKUP_DIR)))).toBe(report.digest);
    const db = openDatabase(authDbPath(), { purpose: DbPurpose.Auth, keyProvider: keys });
    const rows = new SqliteAuthFileStore(db).list();
    db.close();
    const byName = new Map(rows.map((r) => [r.name, r.data]));
    for (const file of source) expect(byName.get(file.name)?.equals(file.data), file.name).toBe(true);
  });

  it("Given a dry run, When it finishes, Then the folder is untouched and no database or temporary folder is left", async () => {
    await writeFakeAuthFolder(authDir);
    const before = authDigest(readAuthFolder(authDir));
    const report = await encryptAuthFolder({
      stateDir: dir,
      keyProvider: staticDbKey(generateDbKey()),
      guard: guard(),
      dryRun: true,
    });
    expect(report.outcome).toBe(ConversionOutcome.WouldConvert);
    expect(authDigest(readAuthFolder(authDir))).toBe(before);
    expect(readdirSync(dir).sort()).toEqual(["auth"]);
  });

  it("Given the daemon running, no key, a symbolic link in auth/ or no session, When encrypting, Then it refuses and changes nothing", async () => {
    await writeFakeAuthFolder(authDir);
    const before = authDigest(readAuthFolder(authDir));
    const keys = staticDbKey(generateDbKey());
    await expect(
      encryptAuthFolder({ stateDir: dir, keyProvider: keys, guard: guard({ running: true, held: true }) }),
    ).rejects.toThrow(/running/);
    await expect(
      encryptAuthFolder({ stateDir: dir, keyProvider: NO_DB_KEY, guard: guard() }),
    ).rejects.toThrow(AuthMigrationError);
    symlinkSync("/etc/hosts", join(authDir, "evil.json"));
    await expect(encryptAuthFolder({ stateDir: dir, keyProvider: keys, guard: guard() })).rejects.toThrow(
      /symbolic/,
    );
    rmSync(join(authDir, "evil.json"));
    expect(authDigest(readAuthFolder(authDir))).toBe(before);
    expect(existsSync(authDbPath())).toBe(false);
    const empty = join(dir, "other");
    mkdirSync(join(empty, "auth"), { recursive: true });
    await expect(encryptAuthFolder({ stateDir: empty, keyProvider: keys, guard: guard() })).rejects.toThrow(
      /creds\.json/,
    );
  });

  it("Given the lock was lost before the swap, When encrypting, Then the folder stays and no auth.sqlite appears", async () => {
    await writeFakeAuthFolder(authDir);
    await expect(
      encryptAuthFolder({
        stateDir: dir,
        keyProvider: staticDbKey(generateDbKey()),
        guard: guard({ running: false, held: false }),
      }),
    ).rejects.toThrow(/lock/);
    expect(existsSync(authDbPath())).toBe(false);
    expect(readAuthFolder(authDir).length).toBeGreaterThan(0);
  });

  it("Given an encrypted session that changed after the migration, When rolled back, Then auth/ gets the CURRENT state byte for byte and the database is kept in backups/", async () => {
    await writeFakeAuthFolder(authDir);
    const keys = staticDbKey(generateDbKey());
    await encryptAuthFolder({ stateDir: dir, keyProvider: keys, guard: guard() });
    const db = openDatabase(authDbPath(), { purpose: DbPurpose.Auth, keyProvider: keys });
    const store = new SqliteAuthFileStore(db);
    store.writeMany([
      { name: "pre-key-999.json", data: Buffer.from('{"new":true}') },
      { name: "pre-key-1.json", data: null },
    ]);
    const current = store.list();
    db.close();

    const report = await exportAuthToFolder({ stateDir: dir, keyProvider: keys, guard: guard() });

    expect(report.outcome).toBe(ConversionOutcome.Converted);
    expect(authDigest(readAuthFolder(authDir))).toBe(authDigest(current));
    expect(existsSync(join(authDir, "pre-key-999.json"))).toBe(true);
    expect(existsSync(join(authDir, "pre-key-1.json"))).toBe(false);
    expect(statSync(join(authDir, "creds.json")).mode & 0o777).toBe(0o600);
    expect(existsSync(authDbPath())).toBe(false);
    expect(inspectDbFile(report.authDb)).toBe(DbFileState.Encrypted);
  });

  it("Given auth/ is not empty, When rolling back, Then it refuses without overwriting", async () => {
    await writeFakeAuthFolder(authDir);
    const keys = staticDbKey(generateDbKey());
    await encryptAuthFolder({ stateDir: dir, keyProvider: keys, guard: guard() });
    writeFileSync(join(authDir, "creds.json"), "{}");
    await expect(exportAuthToFolder({ stateDir: dir, keyProvider: keys, guard: guard() })).rejects.toThrow(
      /not empty/,
    );
    expect(readFileSync(join(authDir, "creds.json"), "utf8")).toBe("{}");
    expect(existsSync(authDbPath())).toBe(true);
  });
});
