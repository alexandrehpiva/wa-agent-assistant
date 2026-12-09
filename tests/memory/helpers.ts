/** Memory test helpers: temporary database with the module migrations and a fake clock. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type MemoryStoreOptions, memoryMigrations, SqliteMemoryStore } from "../../src/memory/index.js";
import { FakeClock } from "../helpers/fake-clock.js";

export interface MemoryFixture {
  dir: string;
  db: DatabaseSync;
  clock: FakeClock;
  store: SqliteMemoryStore;
  dispose(): void;
}

export function createMemoryFixture(options: MemoryStoreOptions = {}): MemoryFixture {
  const dir = mkdtempSync(join(tmpdir(), "wa-memory-"));
  const db = new DatabaseSync(join(dir, "agent.sqlite"));
  for (const migration of memoryMigrations()) migration.up(db);
  const clock = new FakeClock();
  const store = new SqliteMemoryStore(db, { clock, ...options });
  return {
    dir,
    db,
    clock,
    store,
    dispose() {
      // Idempotent: `afterEach` may call it again after the test has already closed the database.
      if (db.isOpen) db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
