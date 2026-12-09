/**
 * SQL of the memory module (tables in `agent.sqlite`). The final migration list is assembled from
 * `memoryMigrations()`; this file only owns its own SQL.
 */
import type { SqlDatabase } from "../core/sql.js";

export const MEMORY_SCHEMA_SQL = `
CREATE TABLE memory_entries (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL, tags_json TEXT NOT NULL DEFAULT '[]',
  pinned INTEGER NOT NULL DEFAULT 0, source TEXT NOT NULL, unverified INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active', version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, created_run_id TEXT, archived_at INTEGER
);
CREATE INDEX idx_memory_status ON memory_entries (status, pinned DESC, updated_at DESC);
CREATE TABLE memory_history (
  entry_id TEXT NOT NULL, version INTEGER NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
  changed_at INTEGER NOT NULL, changed_by TEXT NOT NULL, run_id TEXT, PRIMARY KEY (entry_id, version)
);
CREATE VIRTUAL TABLE memory_fts USING fts5(
  title, body, content = 'memory_entries', content_rowid = 'rowid',
  tokenize = 'unicode61 remove_diacritics 2'
);
CREATE TRIGGER memory_fts_insert AFTER INSERT ON memory_entries BEGIN
  INSERT INTO memory_fts (rowid, title, body) VALUES (new.rowid, new.title, new.body);
END;
CREATE TRIGGER memory_fts_delete AFTER DELETE ON memory_entries BEGIN
  INSERT INTO memory_fts (memory_fts, rowid, title, body) VALUES ('delete', old.rowid, old.title, old.body);
END;
CREATE TRIGGER memory_fts_update AFTER UPDATE OF title, body ON memory_entries BEGIN
  INSERT INTO memory_fts (memory_fts, rowid, title, body) VALUES ('delete', old.rowid, old.title, old.body);
  INSERT INTO memory_fts (rowid, title, body) VALUES (new.rowid, new.title, new.body);
END;
`;

/** Migration contributed to `agent.sqlite`; it is ordered and numbered within the final list. */
export interface MemoryMigration {
  /** Stable step name, for diagnostics. */
  name: string;
  up(db: SqlDatabase): void;
}

export function memoryMigrations(): readonly MemoryMigration[] {
  return [{ name: "memory-v1", up: (db) => db.exec(MEMORY_SCHEMA_SQL) }];
}
