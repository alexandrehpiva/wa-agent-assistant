import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { BATCH1_COLUMNS, buildAgentMigrations } from "../../src/agent/store/migrations.js";
import {
  applySessionsSchema,
  DELEGATION_BATCH1_COLUMNS,
  type DelegationEntry,
  SESSIONS_SCHEMA_SQL,
  SqliteDelegationLog,
  SqliteSessionFlagsStore,
} from "../../src/sessions/index-store.js";
import { runMigrations } from "../../src/store/migrations.js";

const entry = (over: Partial<DelegationEntry> = {}): DelegationEntry => ({
  id: "delegation-1",
  kind: "send",
  targetSessionId: "S1",
  mode: "resume",
  delegated: "readonly",
  runId: "delegation-1",
  state: "queued",
  failureClass: null,
  liveOverride: false,
  idemKey: "idem_a",
  pid: null,
  pidStarted: null,
  queuedAt: 1000,
  startedAt: 1000,
  endedAt: null,
  resultText: null,
  resultRelayedAt: null,
  costUsd: null,
  unlocked: false,
  unlockId: null,
  ...over,
});

describe("sqlite delegation store", () => {
  it("Given a fresh database when applying the sessions schema then the delegation columns equal the initial migration list", () => {
    expect([...DELEGATION_BATCH1_COLUMNS]).toEqual([...(BATCH1_COLUMNS.delegations ?? [])]);
  });

  it("Given the sessions schema applied after the initial migration then the columns still appear (idempotent)", () => {
    const db = new DatabaseSync(":memory:");
    runMigrations(db, buildAgentMigrations([]));
    applySessionsSchema(db);
    applySessionsSchema(db);
    const names = (db.prepare("PRAGMA table_info(delegations)").all() as { name: string }[]).map(
      (r) => r.name,
    );
    for (const [name] of DELEGATION_BATCH1_COLUMNS) expect(names).toContain(name);
    db.close();
  });

  it("Given create and send rows, when listing the created sessions, then only the distinct create targets come back", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(SESSIONS_SCHEMA_SQL);
    applySessionsSchema(db);
    const store = new SqliteDelegationLog(db);
    store.insert(entry({ id: "d1", kind: "create", targetSessionId: "C1", idemKey: null }));
    store.insert(entry({ id: "d2", kind: "send", targetSessionId: "C1", idemKey: null }));
    store.insert(entry({ id: "d3", kind: "send", targetSessionId: "S9", idemKey: null }));
    store.insert(entry({ id: "d4", kind: "create", targetSessionId: "C2", idemKey: null }));
    store.start({
      id: "d5",
      kind: "create",
      targetSessionId: "C3",
      mode: "new",
      delegated: "readonly",
      runId: "d5",
      startedAt: 1,
    });
    expect(store.createdSessionIds().sort()).toEqual(["C1", "C2", "C3"]);
    db.close();
  });

  it("Given a row when updating through its states then every field round-trips and the idempotency lookup honors the window", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(SESSIONS_SCHEMA_SQL);
    applySessionsSchema(db);
    const store = new SqliteDelegationLog(db);
    store.insert(entry());
    store.update("delegation-1", { state: "started", pid: 4242, pidStarted: "tok", liveOverride: true });
    store.update("delegation-1", {
      state: "completed",
      endedAt: 2000,
      costUsd: 1.5,
      resultText: "RESULT",
    });
    store.update("delegation-1", { state: "relayed", resultRelayedAt: 3000 });
    expect(store.get("delegation-1")).toMatchObject({
      state: "relayed",
      pid: 4242,
      pidStarted: "tok",
      liveOverride: true,
      endedAt: 2000,
      costUsd: 1.5,
      resultText: "RESULT",
      resultRelayedAt: 3000,
      queuedAt: 1000,
    });
    expect(store.findByIdem("idem_a", 900)?.id).toBe("delegation-1");
    expect(store.findByIdem("idem_a", 1001)).toBeNull();
    expect(store.findByIdem("idem_other", 0)).toBeNull();
    store.insert(entry({ id: "delegation-2", state: "completed_not_relayed", idemKey: "idem_b" }));
    expect(store.listByStates(["completed_not_relayed"]).map((r) => r.id)).toEqual(["delegation-2"]);
    db.close();
  });

  it("Given session flags when setting and clearing the live override then the value follows", () => {
    const db = new DatabaseSync(":memory:");
    applySessionsSchema(db);
    const flags = new SqliteSessionFlagsStore(db);
    expect(flags.get("S1")).toEqual({ notifyMuted: false, liveOverrideAt: null });
    flags.setLiveOverride("S1", 123, 124);
    expect(flags.get("S1").liveOverrideAt).toBe(123);
    flags.setLiveOverride("S1", null, 125);
    expect(flags.get("S1").liveOverrideAt).toBeNull();
    db.close();
  });
});
