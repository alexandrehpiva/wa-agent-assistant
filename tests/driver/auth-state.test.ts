import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BufferJSON, type UserFacingSocketConfig, useMultiFileAuthState } from "baileys";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SqliteAuthFileStore } from "../../src/core/auth-files.js";
import { DbPurpose, generateDbKey, NO_DB_KEY, staticDbKey } from "../../src/core/db-key.js";
import type { DriverEvent } from "../../src/core/driver.js";
import { openSessionStore } from "../../src/daemon/session-store.js";
import { useAuthFileStoreState } from "../../src/driver/auth-state.js";
import { BaileysDriver, type WaSocket } from "../../src/driver/baileys-driver.js";
import { encryptAuthFolder, readAuthFolder } from "../../src/store/auth-migrate.js";
import {
  DbFileState,
  inspectDbFile,
  openDatabase,
  setDefaultDbKeyProvider,
} from "../../src/store/db-driver.js";
import { FAKE_ME, writeFakeAuthFolder } from "../helpers/fake-auth-folder.js";

type Handler = (events: Record<string, unknown>) => void;

/** Minimal fake socket: nothing touches the network; the decision to ask for a QR is Baileys' based on `auth.creds`. */
class FakeSocket {
  handlers: Handler[] = [];
  user = { id: FAKE_ME.id, lid: FAKE_ME.lid, name: "Me" };
  end = vi.fn(async () => undefined);
  logout = vi.fn(async () => undefined);
  groupFetchAllParticipating = vi.fn(async () => ({}));
  signalRepository = { lidMapping: { getPNsForLIDs: vi.fn(async () => []) } };
  ev = {
    process: (handler: Handler) => {
      this.handlers.push(handler);
      return () => {
        this.handlers = this.handlers.filter((h) => h !== handler);
      };
    },
  };
  emit(events: Record<string, unknown>): void {
    for (const handler of [...this.handlers]) handler(events);
  }
}

const KEY_TYPES = ["pre-key", "session", "sender-key", "app-state-sync-key", "lid-mapping"] as const;
const IDS: Record<(typeof KEY_TYPES)[number], string[]> = {
  "pre-key": ["1", "2", "40", "999"],
  session: ["5511999990001.0", "123456789_1.0"],
  "sender-key": ["120363000000000001@g.us::5511999990001::0"],
  "app-state-sync-key": ["AAAAAA"],
  "lid-mapping": ["5511999990001", "123456789_reverse"],
};

const serialize = (value: unknown) => JSON.stringify(value, BufferJSON.replacer);
/** Absent ids: the folder returns `null` and Baileys' key cache omits them; what matters are the present ones. */
const present = (value: unknown) =>
  serialize(
    Object.fromEntries(
      Object.entries((value ?? {}) as Record<string, unknown>)
        .filter(([, v]) => v != null)
        .sort(([a], [b]) => (a < b ? -1 : 1)),
    ),
  );

let dir: string;
let authDir: string;
beforeEach(async () => {
  vi.stubEnv("WA_DB_DRIVER", "sqlite3mc");
  dir = await mkdtemp(join(tmpdir(), "wa-auth-state-"));
  authDir = join(dir, "auth");
});
afterEach(async () => {
  setDefaultDbKeyProvider(NO_DB_KEY);
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

async function folderView(folder: string) {
  const { state } = await useMultiFileAuthState(folder);
  const keys: Record<string, string> = {};
  for (const type of KEY_TYPES) keys[type] = present(await state.keys.get(type, IDS[type]));
  return { creds: serialize(state.creds), keys };
}

function startDriver(store: ReturnType<typeof openSessionStore>) {
  const configs: UserFacingSocketConfig[] = [];
  const sockets: FakeSocket[] = [];
  const events: DriverEvent[] = [];
  const driver = new BaileysDriver({
    authDir,
    logger: pino({ level: "silent" }),
    random: () => 0,
    resolveVersion: async () => [2, 3000, 1],
    ...(store ? { authStore: store.store } : {}),
    makeSocket: (config) => {
      configs.push(config);
      const sock = new FakeSocket();
      sockets.push(sock);
      return sock as unknown as WaSocket;
    },
  });
  driver.onEvent((e) => events.push(e));
  return { driver, configs, sockets, events };
}

describe("encrypted WhatsApp session in auth.sqlite", () => {
  it("Given a Baileys folder imported into auth.sqlite, When the daemon path opens it, Then the socket gets the same registered credentials and keys as the folder (no new QR) and a creds update survives a restart", async () => {
    await writeFakeAuthFolder(authDir);
    const expected = await folderView(authDir);
    const master = generateDbKey();
    await encryptAuthFolder({
      stateDir: dir,
      keyProvider: staticDbKey(master),
      guard: {
        assertStopped: async () => undefined,
        hold: async () => ({ stillHeld: async () => true, release: async () => undefined }),
      },
    });
    expect(await readdir(authDir)).toEqual([]);
    // The real daemon opens through the default provider (Keychain): here, the same key in memory.
    setDefaultDbKeyProvider(staticDbKey(master));

    const session = openSessionStore(dir, authDir);
    expect(session).not.toBeNull();
    const first = startDriver(session);
    await first.driver.start();
    const config = first.configs[0];
    expect(config?.auth?.creds.registered).toBe(true);
    expect(config?.auth?.creds.me?.id).toBe(FAKE_ME.id);
    expect(serialize(config?.auth?.creds)).toBe(expected.creds);
    for (const type of KEY_TYPES) {
      const got = await config?.auth?.keys.get(type, IDS[type]);
      expect(present(got), type).toBe(expected.keys[type]);
    }

    // Connects like an already linked device: no QR, connected state.
    first.sockets[0]?.emit({ "connection.update": { connection: "open" } });
    await vi.waitFor(() =>
      expect(first.events.some((e) => e.type === "connection" && e.state === "connected")).toBe(true),
    );
    expect(first.events.some((e) => e.type === "qr")).toBe(false);

    // Baileys changes the credentials and writes keys: everything goes to the encrypted database, nothing to the folder.
    if (config?.auth) config.auth.creds.accountSyncCounter = 7;
    await config?.auth?.keys.set({
      "pre-key": { "500": { public: Buffer.alloc(32, 1), private: Buffer.alloc(32, 2) } },
    });
    first.sockets[0]?.emit({ "creds.update": {} });
    await vi.waitFor(async () => {
      const db = openDatabase(join(dir, "auth.sqlite"), { purpose: DbPurpose.Auth });
      const creds = new SqliteAuthFileStore(db).read("creds.json");
      db.close();
      expect(creds?.toString("utf8")).toContain('"accountSyncCounter":7');
    });
    await first.driver.stop();
    session?.close();
    expect(await readdir(authDir)).toEqual([]);
    expect(inspectDbFile(join(dir, "auth.sqlite"))).toBe(DbFileState.Encrypted);

    // Restart: opens again, stays linked and keeps the change.
    const again = openSessionStore(dir, authDir);
    const second = startDriver(again);
    await second.driver.start();
    expect(second.configs[0]?.auth?.creds.registered).toBe(true);
    expect(second.configs[0]?.auth?.creds.accountSyncCounter).toBe(7);
    const preKey = await second.configs[0]?.auth?.keys.get("pre-key", ["500"]);
    expect(preKey?.["500"]?.public).toEqual(Buffer.alloc(32, 1));
    await second.driver.stop();
    again?.close();
  });

  it("Given auth.sqlite and no key in the Keychain, When the daemon path opens the session, Then it fails closed instead of falling back to the folder or a new QR", async () => {
    await writeFakeAuthFolder(authDir);
    await encryptAuthFolder({
      stateDir: dir,
      keyProvider: staticDbKey(generateDbKey()),
      guard: {
        assertStopped: async () => undefined,
        hold: async () => ({ stillHeld: async () => true, release: async () => undefined }),
      },
    });
    expect(() => openSessionStore(dir, authDir)).toThrow(/encrypted/);
  });

  it("Given no auth.sqlite, When the daemon path looks for it, Then it keeps the folder session (no change for unmigrated installs)", async () => {
    await writeFakeAuthFolder(authDir);
    expect(openSessionStore(dir, authDir)).toBeNull();
    expect(readAuthFolder(authDir).length).toBeGreaterThan(0);
  });

  it("Given the file-store adapter, When values are written and read, Then it mirrors useMultiFileAuthState byte for byte (same names, same JSON)", async () => {
    await writeFakeAuthFolder(authDir);
    const db = openDatabase(":memory:", { purpose: DbPurpose.Auth });
    const store = new SqliteAuthFileStore(db);
    store.writeMany(readAuthFolder(authDir));
    const fromDb = useAuthFileStoreState(store);
    const fromFolder = await useMultiFileAuthState(authDir);
    expect(serialize(fromDb.state.creds)).toBe(serialize(fromFolder.state.creds));
    // A write through both paths produces the same bytes under the same name.
    const value = { "a:b/c": { public: Buffer.alloc(32, 9), private: Buffer.alloc(32, 8) } };
    await fromDb.state.keys.set({ "pre-key": value });
    await fromFolder.state.keys.set({ "pre-key": value });
    const folderNow = new Map(readAuthFolder(authDir).map((f) => [f.name, f.data]));
    const written = store.read("pre-key-a-b__c.json");
    expect(written?.equals(folderNow.get("pre-key-a-b__c.json") as Buffer)).toBe(true);
    db.close();
  });
});
