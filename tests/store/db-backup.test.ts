import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SqliteAgentStore } from "../../src/agent/store/index.js";
import { DbPurpose, deriveDbKey, generateDbKey, NO_DB_KEY, staticDbKey } from "../../src/core/db-key.js";
import {
  BACKUP_MANIFEST,
  BackupError,
  backupDatabases,
  restoreDatabases,
} from "../../src/store/db-backup.js";
import { DbFileState, inspectDbFile, openCipherFile } from "../../src/store/db-driver.js";
import {
  ConversionDirection,
  type ConversionTarget,
  convertDatabases,
  type DaemonGuard,
} from "../../src/store/db-encrypt.js";
import { SqliteStore } from "../../src/store/sqlite-store.js";
import { FakeClock } from "../helpers/fake-clock.js";
import { ANA, msg } from "./fixtures.js";

const WORD = "assuntoreservado";

let dir: string;
let targets: ConversionTarget[];
beforeEach(() => {
  vi.stubEnv("WA_DB_DRIVER", "sqlite3mc");
  dir = mkdtempSync(join(tmpdir(), "wa-db-backup-"));
  targets = [
    { name: "messages", path: join(dir, "db.sqlite"), purpose: DbPurpose.Messages },
    { name: "agent", path: join(dir, "agent.sqlite"), purpose: DbPurpose.Agent },
    { name: "auth", path: join(dir, "auth.sqlite"), purpose: DbPurpose.Auth },
  ];
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function seed(count = 3): void {
  const store = new SqliteStore(join(dir, "db.sqlite"));
  store.upsertMessages(
    Array.from({ length: count }, (_, i) =>
      msg({ id: `M${i}`, chatJid: ANA, text: `${WORD} ${i}`, timestamp: i + 1 }),
    ),
  );
  store.close();
  new SqliteAgentStore({ path: join(dir, "agent.sqlite"), clock: new FakeClock() }).close();
}

function guard(state = { running: false }): DaemonGuard {
  return {
    assertStopped: async () => {
      if (state.running) throw new Error("The daemon is running.");
    },
    hold: async () => ({ stillHeld: async () => true, release: async () => undefined }),
  };
}

const countMessages = (path: string, key: Uint8Array | null): number => {
  const db = openCipherFile(path, key);
  try {
    return Number(db.prepare("SELECT count(*) AS n FROM messages").get()?.n);
  } finally {
    db.close();
  }
};

describe("wa db backup / restore", () => {
  it("Given plain-text databases, a key and the daemon writing, When backed up, Then the copies are encrypted with the same subkeys, verified, listed in the manifest with SHA-256, and nothing plain is left behind", () => {
    seed();
    const master = generateDbKey();
    const live = new SqliteStore(join(dir, "db.sqlite"));
    const dest = join(dir, "out", "b1");
    const report = backupDatabases({
      targets,
      destDir: dest,
      keyProvider: staticDbKey(master),
      daemonRunning: true,
    });
    live.upsertMessages([msg({ id: "LATE", chatJid: ANA, text: "depois", timestamp: 99 })]);
    live.close();

    expect(report.files.map((f) => [f.name, f.encrypted, f.sourceState])).toEqual([
      ["messages", true, DbFileState.Plaintext],
      ["agent", true, DbFileState.Plaintext],
    ]);
    expect(report.skipped).toEqual([{ name: "auth", reason: "no database yet" }]);
    expect(report.allEncrypted).toBe(true);
    expect(statSync(dest).mode & 0o777).toBe(0o700);
    expect(readdirSync(dest).sort()).toEqual(["agent.sqlite", BACKUP_MANIFEST, "messages.sqlite"]);
    const file = join(dest, "messages.sqlite");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file).includes(Buffer.from(WORD))).toBe(false);
    expect(createHash("sha256").update(readFileSync(file)).digest("hex")).toBe(report.files[0]?.sha256);
    expect(countMessages(file, deriveDbKey(master, DbPurpose.Messages))).toBe(3);
    const manifest = JSON.parse(readFileSync(join(dest, BACKUP_MANIFEST), "utf8"));
    expect(manifest.files[0]).toMatchObject({
      name: "messages",
      encrypted: true,
      sha256: report.files[0]?.sha256,
    });
    expect(JSON.stringify(manifest)).not.toContain(master.toString("hex"));
  });

  it("Given encrypted databases and the daemon stopped, When backed up, Then the copies stay encrypted and the row counts match exactly", async () => {
    seed(5);
    const keys = staticDbKey(generateDbKey());
    await convertDatabases({
      direction: ConversionDirection.Encrypt,
      stateDir: dir,
      targets: targets.slice(0, 2),
      keyProvider: keys,
      guard: guard(),
    });
    const report = backupDatabases({
      targets,
      destDir: join(dir, "b2"),
      keyProvider: keys,
      daemonRunning: false,
    });
    expect(report.files.every((f) => f.encrypted && f.sourceState === DbFileState.Encrypted)).toBe(true);
    expect(report.files[0]?.tables.messages).toBe(5);
  });

  it("Given no key, When --require-encrypted is asked, Then it refuses before writing; without it, the copy is plain and the report says so", () => {
    seed();
    expect(() =>
      backupDatabases({
        targets,
        destDir: join(dir, "b3"),
        keyProvider: NO_DB_KEY,
        daemonRunning: true,
        requireEncrypted: true,
      }),
    ).toThrow(BackupError);
    expect(existsSync(join(dir, "b3"))).toBe(false);
    const plain = backupDatabases({
      targets,
      destDir: join(dir, "b4"),
      keyProvider: NO_DB_KEY,
      daemonRunning: true,
    });
    expect(plain.allEncrypted).toBe(false);
    expect(inspectDbFile(join(dir, "b4", "messages.sqlite"))).toBe(DbFileState.Plaintext);
  });

  it("Given a destination that is not empty, When backed up, Then it refuses and leaves the folder as it was", () => {
    seed();
    const dest = join(dir, "busy");
    mkdirSync(dest);
    writeFileSync(join(dest, "keep.txt"), "x");
    expect(() =>
      backupDatabases({
        targets,
        destDir: dest,
        keyProvider: staticDbKey(generateDbKey()),
        daemonRunning: true,
      }),
    ).toThrow(/not empty/);
    expect(readdirSync(dest)).toEqual(["keep.txt"]);
  });

  it("Given a backup and newer data, When restored with the daemon stopped, Then the databases return to the backup and the current files are kept in backups/pre-restore-*", async () => {
    seed(2);
    const keys = staticDbKey(generateDbKey());
    const dest = join(dir, "b5");
    backupDatabases({ targets, destDir: dest, keyProvider: keys, daemonRunning: false });
    seed(6);
    expect(countMessages(join(dir, "db.sqlite"), null)).toBe(6);

    await expect(
      restoreDatabases({
        fromDir: dest,
        stateDir: dir,
        targets,
        keyProvider: keys,
        guard: guard({ running: true }),
      }),
    ).rejects.toThrow(/running/);
    const report = await restoreDatabases({
      fromDir: dest,
      stateDir: dir,
      targets,
      keyProvider: keys,
      guard: guard(),
    });

    expect(report.restored.map((r) => r.name)).toEqual(["messages", "agent"]);
    expect(inspectDbFile(join(dir, "db.sqlite"))).toBe(DbFileState.Encrypted);
    const store = new SqliteStore(join(dir, "db.sqlite"), { keyProvider: keys });
    expect(store.searchMessages(WORD, undefined, 50)).toHaveLength(2);
    store.close();
    expect(countMessages(join(report.savedCurrentTo, "messages.sqlite"), null)).toBe(6);
  });

  it("Given a backup file changed after the backup, When restored, Then it refuses before touching the current databases", async () => {
    seed(2);
    const keys = staticDbKey(generateDbKey());
    const dest = join(dir, "b6");
    backupDatabases({ targets, destDir: dest, keyProvider: keys, daemonRunning: false });
    const file = join(dest, "agent.sqlite");
    const bytes = readFileSync(file);
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 0xff;
    writeFileSync(file, bytes);
    const before = readFileSync(join(dir, "db.sqlite"));
    await expect(
      restoreDatabases({ fromDir: dest, stateDir: dir, targets, keyProvider: keys, guard: guard() }),
    ).rejects.toThrow(/SHA-256/);
    expect(readFileSync(join(dir, "db.sqlite")).equals(before)).toBe(true);
  });
});
