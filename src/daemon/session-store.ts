/**
 * The daemon's WhatsApp session: with `auth.sqlite` present, the session is read and written there (encrypted
 * with the `auth` subkey) and the `auth/` folder must be empty; without it, nothing changes (Baileys `auth/`
 * folder). The presence of the file is the switch, written only by the `wa db auth encrypt` migration. Fails
 * closed: an `auth.sqlite` that does not open (no key, wrong key) blocks startup, never falls back to the folder
 * nor generates a new QR code.
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { type AuthFileStore, SqliteAuthFileStore } from "../core/auth-files.js";
import { DbPurpose } from "../core/db-key.js";
import type { SqlDatabase } from "../core/sql.js";
import { DbFileState, inspectDbFile, openDatabase } from "../store/db-driver.js";

export const AUTH_DB_FILE = "auth.sqlite";

export interface OpenSessionStore {
  store: AuthFileStore;
  /** Files left in `auth/` (should be 0 after the migration). */
  leftoverFolderFiles: number;
  close(): void;
}

export function openSessionStore(stateDir: string, authDir: string): OpenSessionStore | null {
  const path = join(stateDir, AUTH_DB_FILE);
  const state = inspectDbFile(path);
  if (state === DbFileState.Missing || state === DbFileState.Empty) return null;
  const db: SqlDatabase = openDatabase(path, { purpose: DbPurpose.Auth });
  try {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = NORMAL");
    db.exec("PRAGMA busy_timeout = 5000");
    const store = new SqliteAuthFileStore(db);
    let leftoverFolderFiles = 0;
    try {
      leftoverFolderFiles = readdirSync(authDir).length;
    } catch {
      leftoverFolderFiles = 0;
    }
    return { store, leftoverFolderFiles, close: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}
