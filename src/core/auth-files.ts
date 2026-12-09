/**
 * WhatsApp session stored in a database: the same "files" that Baileys' `useMultiFileAuthState` writes to
 * `auth/` (file name -> exact JSON bytes), in a table of the encrypted `auth.sqlite`. Storing the exact bytes under
 * the exact name makes import and export verifiable byte for byte and keeps the same serialization as Baileys (no
 * new format to get wrong). Pure part only; the Baileys adapter lives in `driver/auth-state.ts` and the migration
 * in `store/auth-migrate.ts`.
 */
import type { SqlDatabase } from "./sql.js";

export const AUTH_FILES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS auth_files (
  name TEXT PRIMARY KEY NOT NULL,
  data BLOB NOT NULL,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;
`;

/** An accepted name is that of a flat file in `auth/`: no slash, no `..`, no NUL, not empty. */
export function isSafeAuthFileName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 255 &&
    name !== "." &&
    name !== ".." &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !name.includes("\0")
  );
}

/** Synchronous port for the session "files". */
export interface AuthFileStore {
  read(name: string): Buffer | null;
  /** Writes and deletes in a single transaction (`data: null` deletes). */
  writeMany(entries: readonly { name: string; data: Uint8Array | null }[]): void;
  list(): { name: string; data: Buffer }[];
  count(): number;
  clear(): void;
}

export class SqliteAuthFileStore implements AuthFileStore {
  constructor(
    private readonly db: SqlDatabase,
    private readonly now: () => number = Date.now,
  ) {
    db.exec(AUTH_FILES_SCHEMA_SQL);
  }

  read(name: string): Buffer | null {
    const row = this.db.prepare("SELECT data FROM auth_files WHERE name = ?").get(name);
    const data = row?.data;
    return data instanceof Uint8Array ? Buffer.from(data) : null;
  }

  writeMany(entries: readonly { name: string; data: Uint8Array | null }[]): void {
    if (entries.length === 0) return;
    for (const entry of entries)
      if (!isSafeAuthFileName(entry.name)) throw new Error("unsafe session file name");
    const upsert = this.db.prepare(
      "INSERT INTO auth_files (name, data, updated_at) VALUES (?, ?, ?) ON CONFLICT (name) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at",
    );
    const remove = this.db.prepare("DELETE FROM auth_files WHERE name = ?");
    const nested = this.db.isTransaction;
    if (!nested) this.db.exec("BEGIN IMMEDIATE");
    try {
      const at = this.now();
      for (const entry of entries) {
        if (entry.data === null) remove.run(entry.name);
        else upsert.run(entry.name, entry.data, at);
      }
      if (!nested) this.db.exec("COMMIT");
    } catch (error) {
      if (!nested && this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  list(): { name: string; data: Buffer }[] {
    return this.db
      .prepare("SELECT name, data FROM auth_files ORDER BY name")
      .all()
      .map((row) => ({ name: String(row.name), data: Buffer.from(row.data as Uint8Array) }));
  }

  count(): number {
    return Number(this.db.prepare("SELECT count(*) AS n FROM auth_files").get()?.n ?? 0);
  }

  clear(): void {
    this.db.exec("DELETE FROM auth_files");
  }
}
