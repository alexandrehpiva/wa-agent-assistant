import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { BackendQueue } from "../../../src/agent/backends/index.js";
import {
  BACKEND_SESSION_TTL_MS,
  buildAgentMigrations,
  ensureBackendStateTables,
  type ModuleMigration,
  SqliteAgentStore,
} from "../../../src/agent/store/index.js";
import { DbPurpose } from "../../../src/core/db-key.js";
import { HOME_ACCOUNT_LABEL, parseAssistantConfig } from "../../../src/policy/assistant-config-schema.js";
import { SESSIONS_SCHEMA_SQL } from "../../../src/sessions/index.js";
import { openDatabase } from "../../../src/store/db-driver.js";
import { runMigrations } from "../../../src/store/migrations.js";
import { FakeClock } from "../../helpers/fake-clock.js";

const SESSIONS: ModuleMigration = { name: "sessions", up: (db) => db.exec(SESSIONS_SCHEMA_SQL) };
const OLD_SESSION = "11111111-2222-4333-8444-555555555555";
const HOME = HOME_ACCOUNT_LABEL;
const HOME_REF = { account: HOME, backendId: "claude-1" };
const ACCOUNT_2 = { account: "/Users/me/claude-2", backendId: "claude-2" };

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function tempPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "wa-agent-backends-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "agent.sqlite");
}

/** A database as it was before the queue: all versioned migrations, the main conversation and the global lock. */
function createPreQueueDatabase(path: string, blockedUntil: number): number {
  const db = new DatabaseSync(path);
  const version = runMigrations(db, buildAgentMigrations([SESSIONS]));
  db.prepare(
    "UPDATE agent_state SET claude_session_id = ?, session_turns = 7, blocked_until = ? WHERE id = 1",
  ).run(OLD_SESSION, blockedUntil);
  db.close();
  return version;
}

const versionOf = (store: SqliteAgentStore): number =>
  (store.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;

function open(path: string, clock: FakeClock): SqliteAgentStore {
  const store = new SqliteAgentStore({ path, clock, extraMigrations: [SESSIONS] });
  cleanups.unshift(() => store.close());
  return store;
}

describe("agent_backend_state migration", () => {
  it("(f) Given an existing database from before the queue, when the new build opens it, then the tables appear, the versioned migrations stay put and the current conversation belongs to ~/.claude", () => {
    const clock = new FakeClock();
    const path = tempPath();
    const version = createPreQueueDatabase(path, clock.now() + 3_600_000);

    const store = open(path, clock);

    expect(versionOf(store)).toBe(version);
    expect(store.backends.list()).toEqual([]);
    expect(store.state.get()).toMatchObject({ claudeSessionId: OLD_SESSION, sessionTurns: 7 });
    expect(store.backends.ownerOf(OLD_SESSION)).toBe(HOME);
  });

  it("(f) Given the old global block in agent_state, when the new build opens the database, then no account inherits it (the next run learns the limit again per account)", () => {
    const clock = new FakeClock();
    const path = tempPath();
    createPreQueueDatabase(path, clock.now() + 3_600_000);

    const store = open(path, clock);
    const specs = parseAssistantConfig({}).backends;
    const queue = new BackendQueue({ specs: () => specs, state: store.backends, clock });

    expect(queue.classBlock("assistant-turn")).toBeNull();
    const home = queue.home();
    expect(home).not.toBeNull();
    if (home) expect(queue.usageBlockedUntil(home)).toBeNull();
  });

  it("(f) Given a database already with the tables and rows, when it is opened again, then the rows survive and the main conversation is not re-seeded", () => {
    const clock = new FakeClock();
    const path = tempPath();
    createPreQueueDatabase(path, 0);
    const first = new SqliteAgentStore({ path, clock, extraMigrations: [SESSIONS] });
    first.backends.recordBlock(ACCOUNT_2, {
      reason: "usage_limit",
      until: clock.now() + 1000,
      failure: "usage_limit",
    });
    first.backends.bindSession(OLD_SESSION, ACCOUNT_2.account);
    first.close();

    const second = open(path, clock);

    expect(second.backends.get(ACCOUNT_2.account)).toMatchObject({
      blockedUntil: clock.now() + 1000,
      blockReason: "usage_limit",
    });
    expect(second.backends.ownerOf(OLD_SESSION)).toBe(ACCOUNT_2.account);
  });

  it("(f) Given two connections opening the same database, when both run the creation, then neither fails and the seed happens once", () => {
    const clock = new FakeClock();
    const path = tempPath();
    createPreQueueDatabase(path, 0);
    const a = new DatabaseSync(path);
    const b = new DatabaseSync(path);
    cleanups.unshift(() => {
      a.close();
      b.close();
    });
    a.exec("PRAGMA busy_timeout = 2000");
    b.exec("PRAGMA busy_timeout = 2000");

    ensureBackendStateTables(a, { homeAccount: HOME, now: clock.now() });
    a.prepare("UPDATE agent_backend_sessions SET account = ? WHERE session_id = ?").run(
      ACCOUNT_2.account,
      OLD_SESSION,
    );
    ensureBackendStateTables(b, { homeAccount: HOME, now: clock.now() });

    const rows = b.prepare("SELECT session_id, account FROM agent_backend_sessions").all();
    expect(rows).toEqual([{ session_id: OLD_SESSION, account: ACCOUNT_2.account }]);
  });

  it("(f) Given another connection holding the write lock, when the creation runs, then it waits for the lock instead of seeing half a table", () => {
    const clock = new FakeClock();
    const path = tempPath();
    createPreQueueDatabase(path, 0);
    const holder = new DatabaseSync(path);
    const opener = new DatabaseSync(path);
    cleanups.unshift(() => {
      holder.close();
      opener.close();
    });
    opener.exec("PRAGMA busy_timeout = 50");
    holder.exec("BEGIN IMMEDIATE");

    expect(() => ensureBackendStateTables(opener, { homeAccount: HOME, now: clock.now() })).toThrow(
      /locked|busy/i,
    );
    holder.exec("ROLLBACK");
    ensureBackendStateTables(opener, { homeAccount: HOME, now: clock.now() });

    expect(opener.prepare("SELECT account FROM agent_backend_sessions").all()).toEqual([{ account: HOME }]);
  });
});

describe("boot with the account tables already in place", () => {
  it("(E) Given the account tables already created and another connection holding the write lock, when the creation runs again, then it returns without asking for the lock", () => {
    const clock = new FakeClock();
    const path = tempPath();
    createPreQueueDatabase(path, 0);
    const holder = new DatabaseSync(path);
    const opener = new DatabaseSync(path);
    cleanups.unshift(() => {
      holder.close();
      opener.close();
    });
    ensureBackendStateTables(opener, { homeAccount: HOME, now: clock.now() });
    opener.exec("PRAGMA busy_timeout = 50");
    holder.exec("BEGIN IMMEDIATE");

    expect(() => ensureBackendStateTables(opener, { homeAccount: HOME, now: clock.now() })).not.toThrow();
    holder.exec("ROLLBACK");
  });

  it("(E) Given a store already opened once and another connection holding the write lock, when the store opens again, then it opens without error and reads the state", () => {
    const clock = new FakeClock();
    const path = tempPath();
    new SqliteAgentStore({ path, clock, extraMigrations: [SESSIONS] }).close();
    // Same driver as the store: two SQLite libraries in the same process do not see each other's locks.
    const holder = openDatabase(path, { purpose: DbPurpose.Agent });
    cleanups.unshift(() => holder.close());
    holder.exec("BEGIN IMMEDIATE");

    const started = Date.now();
    const store = new SqliteAgentStore({ path, clock, extraMigrations: [SESSIONS] });
    cleanups.unshift(() => store.close());

    expect(store.backends.ownerOf(OLD_SESSION)).toBeNull();
    expect(Date.now() - started).toBeLessThan(2_000);
    holder.exec("ROLLBACK");
  });
});

describe("BackendStateStore transitions are conditional and atomic", () => {
  it("Given a block recorded after the attempt started, when the success is recorded, then the block stays", () => {
    const clock = new FakeClock();
    const store = new SqliteAgentStore({ path: ":memory:", clock });
    const startedAt = clock.now();
    clock.advance(5);
    store.backends.recordBlock(HOME_REF, {
      reason: "usage_limit",
      until: clock.now() + 60_000,
      failure: "usage_limit",
    });
    clock.advance(5);

    store.backends.recordSuccess(HOME_REF, { startedAt, answeredMain: true });

    expect(store.backends.get(HOME)).toMatchObject({
      blockReason: "usage_limit",
      blockedUntil: startedAt + 5 + 60_000,
      lastFailure: "usage_limit",
      lastAnsweredAt: clock.now(),
    });
    store.close();
  });

  it("Given a block recorded before the attempt started, when the success is recorded, then the block and the last failure clear", () => {
    const clock = new FakeClock();
    const store = new SqliteAgentStore({ path: ":memory:", clock });
    store.backends.recordBlock(HOME_REF, {
      reason: "needs_login",
      until: clock.now() + 60_000,
      failure: "not_logged_in",
    });
    clock.advance(5);

    store.backends.recordSuccess(HOME_REF, { startedAt: clock.now(), answeredMain: false });

    expect(store.backends.get(HOME)).toMatchObject({
      blockReason: null,
      blockedUntil: null,
      blockedAt: null,
      lastFailure: null,
      lastAnsweredAt: null,
    });
    store.close();
  });

  it("Given two store handles on the same file, when one records a block and the other a stale success, then the block survives (no read-and-replace)", () => {
    const clock = new FakeClock();
    const path = tempPath();
    const one = open(path, clock);
    const two = open(path, clock);
    const startedAt = clock.now();
    clock.advance(1);

    one.backends.recordBlock(ACCOUNT_2, {
      reason: "usage_limit",
      until: clock.now() + 1000,
      failure: "usage_limit",
    });
    two.backends.recordSuccess(ACCOUNT_2, { startedAt, answeredMain: true });

    expect(one.backends.get(ACCOUNT_2.account)).toMatchObject({
      blockReason: "usage_limit",
      lastAnsweredAt: clock.now(),
    });
  });

  it("Given a failure that does not block, when recorded, then only the last failure changes", () => {
    const clock = new FakeClock();
    const store = new SqliteAgentStore({ path: ":memory:", clock });
    store.backends.recordBlock(HOME_REF, {
      reason: "usage_limit",
      until: clock.now() + 1000,
      failure: "usage_limit",
    });

    store.backends.recordFailure(HOME_REF, "timeout");

    expect(store.backends.get(HOME)).toMatchObject({ blockReason: "usage_limit", lastFailure: "timeout" });
    store.close();
  });

  it("Given a renamed account, when recorded again, then the row is the same (keyed by the account) with the new id", () => {
    const clock = new FakeClock();
    const store = new SqliteAgentStore({ path: ":memory:", clock });
    store.backends.recordFailure(ACCOUNT_2, "timeout");

    store.backends.recordFailure({ ...ACCOUNT_2, backendId: "account-b" }, "timeout");

    expect(store.backends.list()).toEqual([
      expect.objectContaining({ account: ACCOUNT_2.account, backendId: "account-b" }),
    ]);
    store.close();
  });
});

describe("a block remembers the real account it was recorded for", () => {
  it("Given a block recorded with an account identity, when it is read, then the identity is there and a later success clears both", () => {
    const clock = new FakeClock();
    const store = new SqliteAgentStore({ path: ":memory:", clock });
    store.backends.recordBlock(HOME_REF, {
      reason: "usage_limit",
      until: clock.now() + 60_000,
      failure: "usage_limit",
      identity: "9747bf",
    });

    expect(store.backends.get(HOME)?.blockIdentity).toBe("9747bf");

    clock.advance(5);
    store.backends.recordSuccess(HOME_REF, { startedAt: clock.now(), answeredMain: false });

    expect(store.backends.get(HOME)).toMatchObject({ blockedUntil: null, blockIdentity: null });
    store.close();
  });

  it("Given a block recorded with no identity, when it is read, then the identity is null", () => {
    const clock = new FakeClock();
    const store = new SqliteAgentStore({ path: ":memory:", clock });
    store.backends.recordBlock(HOME_REF, {
      reason: "usage_limit",
      until: clock.now() + 1,
      failure: "usage_limit",
    });

    expect(store.backends.get(HOME)?.blockIdentity).toBeNull();
    store.close();
  });

  it("Given a database whose backend state table predates the identity column and holds a block, when the new build opens it, then the column appears and the block survives with no identity", () => {
    const path = tempPath();
    const clock = new FakeClock();
    const first = new SqliteAgentStore({ path, clock, extraMigrations: [SESSIONS] });
    first.backends.recordBlock(HOME_REF, {
      reason: "usage_limit",
      until: clock.now() + 60_000,
      failure: "usage_limit",
    });
    first.db.exec("ALTER TABLE agent_backend_state DROP COLUMN block_identity");
    first.close();

    const reopened = new SqliteAgentStore({ path, clock, extraMigrations: [SESSIONS] });

    const columns = (
      reopened.db.prepare("PRAGMA table_info(agent_backend_state)").all() as { name: string }[]
    ).map((c) => c.name);
    expect(columns).toContain("block_identity");
    expect(reopened.backends.get(HOME)).toMatchObject({ blockReason: "usage_limit", blockIdentity: null });
    reopened.close();
  });
});

describe("BackendStateStore conversation ownership", () => {
  it("Given a conversation that moved to another account, when asking its owner, then the latest binding answers and unknown ones are null", () => {
    const clock = new FakeClock();
    const store = new SqliteAgentStore({ path: ":memory:", clock });
    store.backends.bindSession("c1", HOME);
    clock.advance(1000);
    store.backends.bindSession("c1", ACCOUNT_2.account);

    expect(store.backends.ownerOf("c1")).toBe(ACCOUNT_2.account);
    expect(store.backends.ownerOf("unknown")).toBeNull();
    store.close();
  });

  it("Given a binding older than the retention, when another conversation is bound, then the old one is dropped (it would restart, never resume elsewhere)", () => {
    const clock = new FakeClock();
    const store = new SqliteAgentStore({ path: ":memory:", clock });
    store.backends.bindSession("old", HOME);
    clock.advance(BACKEND_SESSION_TTL_MS + 1);

    store.backends.bindSession("new", HOME);

    expect(store.backends.ownerOf("old")).toBeNull();
    expect(store.backends.ownerOf("new")).toBe(HOME);
    store.close();
  });

  it("(A) Given a binding older than the retention and no write since, when its owner is read, then it is expired on read", () => {
    const clock = new FakeClock();
    const store = new SqliteAgentStore({ path: ":memory:", clock });
    store.backends.bindSession("old", HOME);
    clock.advance(BACKEND_SESSION_TTL_MS + 1);

    expect(store.backends.ownerOf("old")).toBeNull();
    store.close();
  });

  it("(A) Given a binding exactly at the retention, when its owner is read, then it still counts", () => {
    const clock = new FakeClock();
    const store = new SqliteAgentStore({ path: ":memory:", clock });
    store.backends.bindSession("edge", HOME);
    clock.advance(BACKEND_SESSION_TTL_MS);

    expect(store.backends.ownerOf("edge")).toBe(HOME);
    store.close();
  });
});
