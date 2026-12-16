/**
 * Forward-only migrations based on `PRAGMA user_version`.
 * Each migration runs in a transaction; if it fails, nothing changes. A database newer than the code is refused.
 */

import type { SqlDatabase } from "../core/sql.js";
import { WaError } from "../core/types.js";
import {
  SCHEMA_V1,
  SCHEMA_V2,
  SCHEMA_V3,
  SCHEMA_V4,
  SCHEMA_V5,
  SCHEMA_V6,
  SCHEMA_V7,
  SCHEMA_V8,
} from "./schema.js";

export interface Migration {
  /** Resulting version (increasing integer, no gaps, starting at 1). */
  version: number;
  up(db: SqlDatabase): void;
}

export const MIGRATIONS: readonly Migration[] = [
  { version: 1, up: (db) => db.exec(SCHEMA_V1) },
  { version: 2, up: (db) => db.exec(SCHEMA_V2) },
  { version: 3, up: (db) => db.exec(SCHEMA_V3) },
  { version: 4, up: (db) => db.exec(SCHEMA_V4) },
  { version: 5, up: (db) => db.exec(SCHEMA_V5) },
  { version: 6, up: (db) => db.exec(SCHEMA_V6) },
  { version: 7, up: (db) => db.exec(SCHEMA_V7) },
  { version: 8, up: (db) => db.exec(SCHEMA_V8) },
];

export function readUserVersion(db: SqlDatabase): number {
  const row = db.prepare("PRAGMA user_version").get() as { user_version: number } | undefined;
  return row?.user_version ?? 0;
}

/** Applies the pending migrations and returns the final version. */
export function runMigrations(db: SqlDatabase, migrations: readonly Migration[] = MIGRATIONS): number {
  const latest = migrations.reduce((max, m) => Math.max(max, m.version), 0);
  let current = readUserVersion(db);
  if (current > latest) {
    throw new WaError(
      "INTERNAL",
      `Database schema version ${current} is newer than this build supports (${latest}). Upgrade wa-agent-assistant.`,
      { current, latest },
    );
  }
  const pending = [...migrations].filter((m) => m.version > current).sort((a, b) => a.version - b.version);
  for (const migration of pending) {
    if (!Number.isInteger(migration.version) || migration.version !== current + 1) {
      throw new WaError(
        "INTERNAL",
        `Migration gap: expected version ${current + 1}, got ${migration.version}.`,
      );
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      migration.up(db);
      // `PRAGMA` does not accept parameters; the value is an integer validated above.
      db.exec(`PRAGMA user_version = ${migration.version}`);
      db.exec("COMMIT");
    } catch (error) {
      rollbackQuietly(db);
      throw error;
    }
    current = migration.version;
  }
  return current;
}

/**
 * ROLLBACK that never masks the original error: if the ROLLBACK itself fails (e.g. SQLite already undid the
 * transaction), the error the caller is about to rethrow is still the one from the operation.
 */
export function rollbackQuietly(db: SqlDatabase): void {
  try {
    db.exec("ROLLBACK");
  } catch {
    // intentionally ignored
  }
}
