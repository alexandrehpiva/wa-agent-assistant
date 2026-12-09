/**
 * Latest notification of a session: the daemon attaches to the owner's message for the TARGET session the most
 * recent notification that session sent to the owner within the window. Tests the query on both stores.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { applyBatch1Schema, buildAgentMigrations } from "../../../src/agent/store/index.js";
import { MemoryNotifyStore } from "../../../src/sessions/notify/memory-store.js";
import type { NotifyStore, StoredNotification } from "../../../src/sessions/notify/ports.js";
import { SqliteNotifyStore } from "../../../src/sessions/notify/sqlite-store.js";
import { runMigrations } from "../../../src/store/migrations.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function sqliteStore(): SqliteNotifyStore {
  const dir = mkdtempSync(join(tmpdir(), "wa-notices-"));
  const db = new DatabaseSync(join(dir, "agent.db"));
  cleanups.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  runMigrations(db, buildAgentMigrations([]));
  applyBatch1Schema(db);
  return new SqliteNotifyStore(db);
}

let seq = 0;
function notice(over: Partial<StoredNotification>): StoredNotification {
  seq += 1;
  return {
    id: `ntf:${seq}`,
    delegationId: `local:${seq}`,
    sessionId: "sess-a",
    sessionName: "Radar",
    sessionCode: "a3f9c21e",
    kind: "final_report",
    source: "tool",
    text: `aviso ${seq}`,
    textSha256: `sha${seq}`,
    state: "relayed",
    assistantRunId: "run-1",
    depth: 0,
    questionMessageId: null,
    receivedAt: 1000,
    ...over,
  };
}

describe.each([
  ["memory", () => new MemoryNotifyStore() as NotifyStore],
  ["sqlite", () => sqliteStore() as NotifyStore],
])("latestForSession (%s store)", (_name, make) => {
  it("Given two notices of the target session and one of another session, when asked, then the newest of the target comes back", () => {
    const store = make();
    store.insert(notice({ sessionId: "sess-a", text: "a antigo", receivedAt: 1000 }));
    store.insert(notice({ sessionId: "sess-a", text: "a novo", receivedAt: 3000 }));
    store.insert(notice({ sessionId: "sess-b", text: "b mais novo", receivedAt: 4000 }));
    expect(store.latestForSession("sess-a", 0)?.text).toBe("a novo");
  });

  it("Given only notices older than the window or of other sessions, when asked, then nothing comes back", () => {
    const store = make();
    store.insert(notice({ sessionId: "sess-a", text: "velho", receivedAt: 100 }));
    store.insert(notice({ sessionId: "sess-b", text: "outra", receivedAt: 5000 }));
    expect(store.latestForSession("sess-a", 1000)).toBeNull();
    expect(store.latestForSession("sess-c", 0)).toBeNull();
  });

  it("Given a session id in another case, when asked, then it still matches", () => {
    const store = make();
    store.insert(notice({ sessionId: "Sess-A", text: "oi", receivedAt: 1000 }));
    expect(store.latestForSession("sess-a", 0)?.text).toBe("oi");
  });
});
