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
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SqliteAgentStore } from "../../src/agent/store/index.js";
import {
  type DbKeyProvider,
  DbPurpose,
  generateDbKey,
  NO_DB_KEY,
  staticDbKey,
} from "../../src/core/db-key.js";
import { DbFileState, inspectDbFile } from "../../src/store/db-driver.js";
import {
  ConversionDirection,
  ConversionError,
  ConversionOutcome,
  type ConversionTarget,
  convertDatabases,
  type DaemonGuard,
  findPlaintextCopies,
} from "../../src/store/db-encrypt.js";
import { SqliteStore } from "../../src/store/sqlite-store.js";
import { FakeClock } from "../helpers/fake-clock.js";
import { ANA, BRUNO, msg } from "./fixtures.js";

const WORD = "reuniaoconfidencial";

let dir: string;
let targets: ConversionTarget[];
beforeEach(() => {
  // These tests exercise the cipher: they do not depend on the environment WA_DB_DRIVER.
  vi.stubEnv("WA_DB_DRIVER", "sqlite3mc");
  dir = mkdtempSync(join(tmpdir(), "wa-db-encrypt-"));
  targets = [
    { name: "messages", path: join(dir, "db.sqlite"), purpose: DbPurpose.Messages },
    { name: "agent", path: join(dir, "agent.sqlite"), purpose: DbPurpose.Agent },
  ];
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const hashOf = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");

/** Real product databases in plain text (as they are today), with synthetic data. */
function seedPlainState(): void {
  const store = new SqliteStore(join(dir, "db.sqlite"));
  store.upsertChats([
    { jid: ANA, name: "Ana" },
    { jid: BRUNO, name: "Bruno" },
  ]);
  store.upsertMessages([
    msg({ id: "M1", chatJid: ANA, text: `a ${WORD} foi marcada`, timestamp: 1 }),
    msg({ id: "M2", chatJid: BRUNO, text: "ok", timestamp: 2 }),
  ]);
  store.putRaw(ANA, "M1", new Uint8Array([1, 2, 3]), Date.now());
  store.close();
  new SqliteAgentStore({ path: join(dir, "agent.sqlite"), clock: new FakeClock() }).close();
}

interface GuardRig {
  guard: DaemonGuard;
  state: { running: boolean; held: boolean; holds: number; releases: number };
}

function guardRig(): GuardRig {
  const state = { running: false, held: true, holds: 0, releases: 0 };
  return {
    state,
    guard: {
      assertStopped: async () => {
        if (state.running) throw new Error("The daemon is running.");
      },
      hold: async () => {
        state.holds += 1;
        return {
          stillHeld: async () => state.held,
          release: async () => {
            state.releases += 1;
          },
        };
      },
    },
  };
}

function run(direction: ConversionDirection, keys: DbKeyProvider, rig: GuardRig, dryRun = false) {
  return convertDatabases({ direction, stateDir: dir, targets, keyProvider: keys, guard: rig.guard, dryRun });
}

describe("wa db encrypt / decrypt migration", () => {
  it("Given the plain-text databases of the product, When encrypted, Then both are SQLCipher files that the stores reopen with the key, with every row, and a verified plain backup is kept 0600 in a 0700 folder", async () => {
    seedPlainState();
    const keys = staticDbKey(generateDbKey());
    const rig = guardRig();
    const report = await run(ConversionDirection.Encrypt, keys, rig);

    expect(report.targets.map((t) => t.outcome)).toEqual([
      ConversionOutcome.Converted,
      ConversionOutcome.Converted,
    ]);
    for (const t of targets) expect(inspectDbFile(t.path)).toBe(DbFileState.Encrypted);
    expect(readFileSync(targets[0]?.path as string).includes(Buffer.from(WORD))).toBe(false);
    const store = new SqliteStore(targets[0]?.path as string, { keyProvider: keys });
    expect(store.searchMessages(WORD, undefined, 10).map((m) => m.id)).toEqual(["M1"]);
    expect(store.getRaw(ANA, "M1")).toEqual(new Uint8Array([1, 2, 3]));
    store.close();
    new SqliteAgentStore({
      path: targets[1]?.path as string,
      clock: new FakeClock(),
      keyProvider: keys,
    }).close();

    expect(report.backupDir).not.toBeNull();
    const backupDir = report.backupDir as string;
    expect(statSync(backupDir).mode & 0o777).toBe(0o700);
    for (const t of report.targets) {
      expect(t.backupPath).not.toBeNull();
      expect(statSync(t.backupPath as string).mode & 0o777).toBe(0o600);
      expect(inspectDbFile(t.backupPath as string)).toBe(DbFileState.Plaintext);
      expect(t.rows).toBeGreaterThan(0);
    }
    expect(rig.state).toMatchObject({ holds: 1, releases: 1 });
    expect(existsSync(`${targets[0]?.path}.converting`)).toBe(false);
  });

  it("Given a dry run, When it finishes, Then nothing in place changed and no temporary copy is left behind", async () => {
    seedPlainState();
    const before = targets.map((t) => hashOf(t.path));
    const report = await run(ConversionDirection.Encrypt, staticDbKey(generateDbKey()), guardRig(), true);
    expect(report.targets.map((t) => t.outcome)).toEqual([
      ConversionOutcome.WouldConvert,
      ConversionOutcome.WouldConvert,
    ]);
    expect(targets.map((t) => hashOf(t.path))).toEqual(before);
    expect(readdirSync(dir).filter((n) => n.startsWith(".db-") || n === "backups")).toEqual([]);
    expect(report.backupDir).toBeNull();
  });

  it("Given the daemon is running, When encrypt is asked, Then it refuses before taking the lock and nothing changes", async () => {
    seedPlainState();
    const before = targets.map((t) => hashOf(t.path));
    const rig = guardRig();
    rig.state.running = true;
    await expect(run(ConversionDirection.Encrypt, staticDbKey(generateDbKey()), rig)).rejects.toThrow(
      /running/,
    );
    expect(rig.state.holds).toBe(0);
    expect(targets.map((t) => hashOf(t.path))).toEqual(before);
  });

  it("Given no key in the Keychain, When encrypt is asked, Then it refuses and nothing changes", async () => {
    seedPlainState();
    await expect(run(ConversionDirection.Encrypt, NO_DB_KEY, guardRig())).rejects.toThrow(/wa db key init/);
    for (const t of targets) expect(inspectDbFile(t.path)).toBe(DbFileState.Plaintext);
  });

  it("Given the daemon lock was taken by someone else, When the swap is about to happen, Then it stops, the database is unchanged and no work copy is left", async () => {
    seedPlainState();
    const before = hashOf(targets[0]?.path as string);
    const rig = guardRig();
    rig.state.held = false;
    const failure = await run(ConversionDirection.Encrypt, staticDbKey(generateDbKey()), rig).catch((e) => e);
    expect(failure).toBeInstanceOf(ConversionError);
    expect((failure as ConversionError).message).toMatch(/lock/);
    expect(hashOf(targets[0]?.path as string)).toBe(before);
    expect(existsSync(`${targets[0]?.path}.converting`)).toBe(false);
    expect(rig.state.releases).toBe(1);
  });

  it("Given the check after the swap fails, When encrypting, Then the verified backup is put back automatically and the database is plain text again", async () => {
    seedPlainState();
    const master = generateDbKey();
    let calls = 0;
    // 1st read: the real key (migration); then another key: the check through the real path fails.
    const flaky: DbKeyProvider = { masterKey: () => (calls++ === 0 ? Buffer.from(master) : generateDbKey()) };
    const failure = await run(ConversionDirection.Encrypt, flaky, guardRig()).catch((e) => e);
    expect(failure).toBeInstanceOf(ConversionError);
    expect((failure as ConversionError).report.targets[0]?.outcome).toBe(ConversionOutcome.RolledBack);
    expect(inspectDbFile(targets[0]?.path as string)).toBe(DbFileState.Plaintext);
    const store = new SqliteStore(targets[0]?.path as string);
    expect(store.searchMessages(WORD, undefined, 10)).toHaveLength(1);
    store.close();
  });

  it("Given encrypted databases, When decrypt runs, Then they are plain text again with every row and node:sqlite opens them (the rollback path)", async () => {
    seedPlainState();
    const keys = staticDbKey(generateDbKey());
    await run(ConversionDirection.Encrypt, keys, guardRig());
    const again = await run(ConversionDirection.Encrypt, keys, guardRig());
    expect(again.targets.map((t) => t.outcome)).toEqual([
      ConversionOutcome.AlreadyDone,
      ConversionOutcome.AlreadyDone,
    ]);
    const back = await run(ConversionDirection.Decrypt, keys, guardRig());
    expect(back.targets.map((t) => t.outcome)).toEqual([
      ConversionOutcome.Converted,
      ConversionOutcome.Converted,
    ]);
    for (const t of back.targets) expect(inspectDbFile(t.backupPath as string)).toBe(DbFileState.Encrypted);
    const plain = new DatabaseSync(targets[0]?.path as string);
    expect(plain.prepare("SELECT count(*) AS n FROM messages").get()).toEqual({ n: 2 });
    plain.close();
  });

  it("Given a database that does not exist yet, When encrypt runs, Then it is reported as missing and the other one is converted", async () => {
    new SqliteAgentStore({ path: join(dir, "agent.sqlite"), clock: new FakeClock() }).close();
    const report = await run(ConversionDirection.Encrypt, staticDbKey(generateDbKey()), guardRig());
    expect(report.targets.map((t) => t.outcome)).toEqual([
      ConversionOutcome.Missing,
      ConversionOutcome.Converted,
    ]);
  });

  it("Given a backups folder with plain, encrypted and non-SQLite files, When copies are listed, Then only the plain SQLite files appear, by path and size", async () => {
    seedPlainState();
    const backups = join(dir, "backups", "pre-restart-1");
    mkdirSync(backups, { recursive: true });
    const plain = join(backups, "db.sqlite");
    writeFileSync(plain, readFileSync(targets[0]?.path as string));
    writeFileSync(join(backups, "notes.txt"), "hello");
    const keys = staticDbKey(generateDbKey());
    await run(ConversionDirection.Encrypt, keys, guardRig());
    const list = (d: string) =>
      readdirSync(d).map((name) => {
        const path = join(d, name);
        const info = statSync(path);
        return { path, size: info.size, isDir: info.isDirectory() };
      });
    const found = findPlaintextCopies(join(dir, "backups"), list).map((c) => c.path);
    // The old copy and the pre-migration backup (plain text by design) show up; the .txt does not.
    expect(found).toContain(plain);
    expect(found.some((p) => p.includes("pre-encrypt-"))).toBe(true);
    expect(found.some((p) => p.endsWith(".txt"))).toBe(false);
  });
});
