import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createSqliteRevivalStore } from "../../../src/agent/approvals/revival.js";
import {
  applyBatch1Schema,
  BATCH1_COLUMNS,
  buildAgentMigrations,
  type ModuleMigration,
  SqliteAgentStore,
} from "../../../src/agent/store/index.js";
import type { SqlDatabase } from "../../../src/core/sql.js";
import { SESSIONS_SCHEMA_SQL } from "../../../src/sessions/index.js";
import { runMigrations } from "../../../src/store/migrations.js";
import { FakeClock } from "../../helpers/fake-clock.js";

const SESSIONS: ModuleMigration = { name: "sessions", up: (db) => db.exec(SESSIONS_SCHEMA_SQL) };

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function tempPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "wa-agent-batch1-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "agent.sqlite");
}

/** A database created as an existing install would have it: version 3 (core, memory and sessions), with approval and delegation rows. */
function createVersion3Database(path: string): void {
  const db = new DatabaseSync(path);
  const previous = buildAgentMigrations([SESSIONS]).slice(0, 3);
  expect(runMigrations(db, previous)).toBe(3);
  db.exec(`
    INSERT INTO agent_approvals (id, code_hash, run_id, tool_use_id, tool_name, input_hash, tier, summary, status, created_at, expires_at)
      VALUES ('A1', 'h', 'R1', 'U1', 'wa_send_text', 'ih', 'T2', 'send hi', 'approved', 1000, 2000);
    INSERT INTO delegations (id, kind, target_session_id, mode, delegated, started_at, status, cost_usd)
      VALUES ('D1', 'send', 'S1', 'resume', 'readonly', 1000, 'ok', 1.5);
  `);
  db.close();
}

const tablesOf = (db: SqlDatabase): string[] =>
  (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(
    (t) => t.name,
  );
const columnsOf = (db: SqlDatabase, table: string): string[] =>
  (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
const versionOf = (db: SqlDatabase): number =>
  (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;

describe("batch 1 agent-store migration", () => {
  it("Given a database at schema version 3 with data, when opened by the new build, then it moves to 4, keeps every row and gains the batch 1 objects", () => {
    const path = tempPath();
    createVersion3Database(path);

    const store = new SqliteAgentStore({ path, clock: new FakeClock(), extraMigrations: [SESSIONS] });
    cleanups.push(() => store.close());
    const { db } = store;

    expect(versionOf(db)).toBe(4);
    expect(db.prepare("SELECT status, tier FROM agent_approvals WHERE id = 'A1'").get()).toMatchObject({
      status: "approved",
      tier: "T2",
    });
    expect(
      db
        .prepare("SELECT status, cost_usd, live_override, unlocked, depth FROM delegations WHERE id = 'D1'")
        .get(),
    ).toMatchObject({ status: "ok", cost_usd: 1.5, live_override: 0, unlocked: 0, depth: 1 });
    expect(db.prepare("SELECT tainted, input_json FROM agent_approvals WHERE id = 'A1'").get()).toMatchObject(
      {
        tainted: 0,
        input_json: null,
      },
    );
    for (const [table, columns] of Object.entries(BATCH1_COLUMNS))
      for (const [name] of columns) expect(columnsOf(db, table), `${table}.${name}`).toContain(name);
    for (const table of [
      "approval_revivals",
      "approval_preauth",
      "session_notifications",
      "session_flags",
      "unlocks",
      "unlock_requests",
      "agent_totp_state",
    ])
      expect(tablesOf(db), table).toContain(table);
    expect(columnsOf(db, "session_notifications")).toContain("question_message_id");
    expect(columnsOf(db, "session_flags")).toEqual(
      expect.arrayContaining(["notify_muted", "live_override_at"]),
    );
  });

  it("Given a migrated database, when the batch 1 step runs again, then nothing changes and nothing throws", () => {
    const path = tempPath();
    createVersion3Database(path);
    const store = new SqliteAgentStore({ path, clock: new FakeClock(), extraMigrations: [SESSIONS] });
    cleanups.push(() => store.close());
    const schemaBefore = store.db.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all();

    applyBatch1Schema(store.db);
    applyBatch1Schema(store.db);

    expect(store.db.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all()).toEqual(schemaBefore);
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM agent_totp_state").get()).toMatchObject({ n: 1 });
  });

  it("Given a reopened database already at version 4, when opened again, then the version stays and the data is kept", () => {
    const path = tempPath();
    createVersion3Database(path);
    new SqliteAgentStore({ path, extraMigrations: [SESSIONS] }).close();

    const again = new SqliteAgentStore({ path, extraMigrations: [SESSIONS] });
    cleanups.push(() => again.close());

    expect(versionOf(again.db)).toBe(4);
    expect(again.db.prepare("SELECT COUNT(*) AS n FROM delegations").get()).toMatchObject({ n: 1 });
  });

  it("Given a database already past batch 1 but without a column added to batch 1 later (pinned_json), when the store opens it, then the column is added and the revival sweep stops failing", () => {
    const path = tempPath();
    createVersion3Database(path);
    new SqliteAgentStore({ path, extraMigrations: [SESSIONS] }).close();
    // A real earlier state: version 4 without `pinned_json` (the column joined batch 1 later).
    const raw = new DatabaseSync(path);
    raw.exec("ALTER TABLE agent_approvals DROP COLUMN pinned_json");
    expect(() => createSqliteRevivalStore(raw).sweep(10_000, 1_000)).toThrow(/pinned_json/);
    raw.close();

    const again = new SqliteAgentStore({ path, clock: new FakeClock(), extraMigrations: [SESSIONS] });
    cleanups.push(() => again.close());

    expect(versionOf(again.db)).toBe(4);
    expect(columnsOf(again.db, "agent_approvals")).toContain("pinned_json");
    const revival = createSqliteRevivalStore(again.db);
    expect(() => revival.sweep(10_000, 1_000)).not.toThrow();
    revival.savePinned("A1", '{"chat":null,"toChat":null}');
    expect(revival.loadPinned("A1")).toBe('{"chat":null,"toChat":null}');
  });

  it("Given no sessions module, when migrating, then the delegation columns are skipped and the rest is created", () => {
    const store = new SqliteAgentStore({ path: ":memory:", clock: new FakeClock() });
    cleanups.push(() => store.close());

    expect(tablesOf(store.db)).not.toContain("delegations");
    expect(tablesOf(store.db)).toContain("unlocks");
    expect(columnsOf(store.db, "agent_approvals")).toContain("origin_run_id");
  });

  it("Given a module added later, when assembling, then it follows batch 1 and the batch 1 version does not move", () => {
    const base = buildAgentMigrations([SESSIONS]);
    const withLater = buildAgentMigrations([SESSIONS], [{ name: "routines", up: () => undefined }]);

    expect(base.map((m) => m.version)).toEqual([1, 2, 3, 4]);
    expect(withLater.map((m) => m.version)).toEqual([1, 2, 3, 4, 5]);
  });

  it("Given the new tables, when inserting rows that break an invariant, then the database refuses them", () => {
    const store = new SqliteAgentStore({
      path: ":memory:",
      clock: new FakeClock(),
      extraMigrations: [SESSIONS],
    });
    cleanups.push(() => store.close());
    const { db } = store;

    // The bypass is not inherited, the target is of a known kind and session text is always marked as tainted.
    expect(() =>
      db
        .prepare(
          "INSERT INTO unlocks (id, target_kind, target_id, granted_at, grant_channel, inherit_children) VALUES ('u', 'session', 's', 1, 'cli', 1)",
        )
        .run(),
    ).toThrow(/CHECK/);
    expect(() =>
      db
        .prepare(
          "INSERT INTO unlocks (id, target_kind, target_id, granted_at, grant_channel) VALUES ('u', 'fleet', 's', 1, 'cli')",
        )
        .run(),
    ).toThrow(/CHECK/);
    expect(() =>
      db
        .prepare(
          "INSERT INTO session_notifications (id, delegation_id, session_id, kind, source, text, text_sha256, state, tainted, received_at) VALUES ('n', 'd', 's', 'question', 'tool', 't', 'h', 'queued', 0, 1)",
        )
        .run(),
    ).toThrow(/CHECK/);
    expect(() => db.prepare("INSERT INTO agent_totp_state (id) VALUES (2)").run()).toThrow(/CHECK/);
  });

  it("Given two pending unlock requests with the same short code, when inserting, then the second is refused; a decided one frees the code", () => {
    const store = new SqliteAgentStore({ path: ":memory:", clock: new FakeClock() });
    cleanups.push(() => store.close());
    const insert = db_insert(store.db);

    insert("r1", "K7Q2", "pending");
    expect(() => insert("r2", "K7Q2", "pending")).toThrow(/UNIQUE/);
    store.db.prepare("UPDATE unlock_requests SET state = 'granted' WHERE id = 'r1'").run();
    expect(() => insert("r3", "K7Q2", "pending")).not.toThrow();
  });

  it("Given the same notification text sent twice for one delegation and kind, when inserting, then the second is refused (idempotency)", () => {
    const store = new SqliteAgentStore({ path: ":memory:", clock: new FakeClock() });
    cleanups.push(() => store.close());
    const sql =
      "INSERT INTO session_notifications (id, delegation_id, session_id, kind, source, text, text_sha256, state, received_at) VALUES (?, 'd', 's', 'question', 'tool', 't', 'h', 'queued', 1)";

    store.db.prepare(sql).run("n1");
    expect(() => store.db.prepare(sql).run("n2")).toThrow(/UNIQUE/);
  });
});

function db_insert(db: SqlDatabase) {
  return (id: string, code: string, state: string): void => {
    db.prepare(
      "INSERT INTO unlock_requests (id, code, target_kind, target_id, state, requested_at, valid_until) VALUES (?, ?, 'session', 's', ?, 1, 2)",
    ).run(id, code, state);
  };
}

describe("batch 1 port enumerators", () => {
  it("Given the delegation states, when listing them, then the port enumerator matches exactly", async () => {
    const { DELEGATION_STATES } = await import("../../../src/core/agent-ports.js");
    expect([...DELEGATION_STATES]).toEqual([
      "queued",
      "awaiting_handoff",
      "started",
      "completed",
      "completed_not_relayed",
      "relayed",
      "failed",
      "timed_out_unknown",
    ]);
  });
});
