/**
 * Migration of the WhatsApp session (`auth/`, one JSON file per key) to an encrypted `auth.sqlite` and back:
 * `wa db auth encrypt` and `wa db auth rollback`. Always with the daemon stopped and its lock held.
 *
 * encrypt: reads every plain file in `auth/` (a subfolder or symbolic link aborts), writes the exact names and
 * bytes into a working copy encrypted with the `auth` subkey, reopens it and compares byte by byte (SHA-256 per
 * file, count, total bytes, `integrity_check`); only then publishes `auth.sqlite`, renames the folder to
 * `auth.plain-pre-cripto` (a keyless rollback, deleted only with the owner's explicit yes) and leaves `auth/` empty.
 * rollback: exports the CURRENT state of the database (not the old folder, which may be stale) to a new folder,
 * compares byte by byte, restores `auth/` and keeps the database in `backups/auth-sqlite-<date>/`.
 * Nothing here prints content or keys; only counts, byte sizes and paths.
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { isSafeAuthFileName, SqliteAuthFileStore } from "../core/auth-files.js";
import { type DbKeyProvider, DbPurpose, deriveDbKey } from "../core/db-key.js";
import { DbDriverName, DbFileState, inspectDbFile, openCipherFile, openDatabase } from "./db-driver.js";
import { ConversionOutcome, type DaemonGuard } from "./db-encrypt.js";

export const AUTH_DB_FILE = "auth.sqlite";
export const AUTH_PLAIN_BACKUP_DIR = "auth.plain-pre-cripto";

export interface AuthMigrationOptions {
  stateDir: string;
  keyProvider: DbKeyProvider;
  guard: DaemonGuard;
  dryRun?: boolean;
  now?: () => Date;
  progress?: (line: string) => void;
}

export interface AuthMigrationReport {
  outcome: ConversionOutcome;
  files: number;
  bytes: number;
  /** SHA-256 of the sorted list (name + SHA-256 of the content): equal on both sides = exact copy. */
  digest: string;
  authDb: string;
  plainBackup: string | null;
  durationMs: number;
}

export class AuthMigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthMigrationError";
  }
}

interface FileEntry {
  name: string;
  data: Buffer;
}

function sha256(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Digest of a set of files: SHA-256 of the ordered "name\tsha256\n" lines. */
export function authDigest(entries: readonly FileEntry[]): string {
  const lines = [...entries]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((e) => `${e.name}\t${sha256(e.data)}\n`)
    .join("");
  return sha256(lines);
}

/** Reads the session folder; only plain files with a safe name. */
export function readAuthFolder(dir: string): FileEntry[] {
  const entries: FileEntry[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const info = lstatSync(path);
    if (info.isSymbolicLink())
      throw new AuthMigrationError(`unexpected symbolic link in the session folder: ${name}`);
    if (info.isDirectory())
      throw new AuthMigrationError(`unexpected subfolder in the session folder: ${name}`);
    if (!info.isFile()) continue;
    if (!isSafeAuthFileName(name)) throw new AuthMigrationError("unexpected file name in the session folder");
    entries.push({ name, data: readFileSync(path) });
  }
  return entries;
}

function compareSets(expected: readonly FileEntry[], actual: readonly FileEntry[], what: string): void {
  if (expected.length !== actual.length)
    throw new AuthMigrationError(`${what}: ${actual.length} files, expected ${expected.length}`);
  const byName = new Map(actual.map((e) => [e.name, e.data]));
  for (const entry of expected) {
    const other = byName.get(entry.name);
    if (!other?.equals(entry.data)) throw new AuthMigrationError(`${what}: a file differs from the source`);
  }
}

function totalBytes(entries: readonly FileEntry[]): number {
  return entries.reduce((sum, e) => sum + e.data.length, 0);
}

function stamp(date: Date): string {
  return date.toISOString().replace(/[:.]/g, "-");
}

function removeDbFile(path: string): void {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) rmSync(`${path}${suffix}`, { force: true });
}

function readAuthDb(path: string, key: Uint8Array): FileEntry[] {
  const db = openCipherFile(path, key);
  try {
    if (db.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok")
      throw new AuthMigrationError("integrity_check failed on the session database");
    return new SqliteAuthFileStore(db).list();
  } finally {
    db.close();
  }
}

function folderIsEmpty(dir: string): boolean {
  return !existsSync(dir) || readdirSync(dir).length === 0;
}

/** `auth/` -> encrypted `auth.sqlite`. */
export async function encryptAuthFolder(options: AuthMigrationOptions): Promise<AuthMigrationReport> {
  const started = Date.now();
  const progress = options.progress ?? (() => undefined);
  const now = options.now ?? (() => new Date());
  const authDir = join(options.stateDir, "auth");
  const authDb = join(options.stateDir, AUTH_DB_FILE);
  const plainBackup = join(options.stateDir, AUTH_PLAIN_BACKUP_DIR);
  const master = options.keyProvider.masterKey();
  if (!master)
    throw new AuthMigrationError("No database key in the macOS Keychain. Run `wa db key init` first.");
  const key = deriveDbKey(master, DbPurpose.Auth);
  master.fill(0);
  try {
    await options.guard.assertStopped();
    const lock = await options.guard.hold();
    const workDir = join(options.stateDir, `.auth-${options.dryRun ? "dry-run" : "import"}-${stamp(now())}`);
    try {
      const state = inspectDbFile(authDb);
      if (state !== DbFileState.Missing && state !== DbFileState.Empty) {
        const rows = readAuthDb(authDb, key);
        progress(`auth: already in ${AUTH_DB_FILE} (${rows.length} entries)`);
        return {
          outcome: ConversionOutcome.AlreadyDone,
          files: rows.length,
          bytes: totalBytes(rows),
          digest: authDigest(rows),
          authDb,
          plainBackup: existsSync(plainBackup) ? plainBackup : null,
          durationMs: Date.now() - started,
        };
      }
      if (!existsSync(join(authDir, "creds.json")))
        throw new AuthMigrationError("No session in auth/ (creds.json is missing): nothing to migrate.");
      if (!options.dryRun && existsSync(plainBackup))
        throw new AuthMigrationError(`${plainBackup} already exists: move it away before migrating again.`);

      const source = readAuthFolder(authDir);
      const digest = authDigest(source);
      progress(`auth: read ${source.length} files, ${totalBytes(source)} bytes`);

      mkdirSync(workDir, { recursive: true, mode: 0o700 });
      const work = join(workDir, AUTH_DB_FILE);
      const db = openCipherFile(work, key);
      try {
        new SqliteAuthFileStore(db, () => now().getTime()).writeMany(source);
        db.exec("PRAGMA journal_mode = WAL");
        db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
      } finally {
        db.close();
      }
      chmodSync(work, 0o600);
      if (inspectDbFile(work) !== DbFileState.Encrypted)
        throw new AuthMigrationError("the session database was not written encrypted");
      const imported = readAuthDb(work, key);
      compareSets(source, imported, "imported session");
      if (authDigest(imported) !== digest) throw new AuthMigrationError("imported session digest differs");
      progress(`auth: verified byte for byte (${imported.length} entries)`);

      if (options.dryRun) {
        return {
          outcome: ConversionOutcome.WouldConvert,
          files: source.length,
          bytes: totalBytes(source),
          digest,
          authDb,
          plainBackup: null,
          durationMs: Date.now() - started,
        };
      }
      if (!(await lock.stillHeld()))
        throw new AuthMigrationError("the daemon lock was taken by another process; nothing was swapped");

      // Publish: database first, then move the folder out of the way (rename is atomic on the same disk).
      renameSync(work, authDb);
      for (const suffix of ["-wal", "-shm"]) rmSync(`${work}${suffix}`, { force: true });
      try {
        renameSync(authDir, plainBackup);
        mkdirSync(authDir, { mode: 0o700 });
        const check = openDatabase(authDb, {
          purpose: DbPurpose.Auth,
          keyProvider: options.keyProvider,
          driver: DbDriverName.Cipher,
        });
        try {
          compareSets(source, new SqliteAuthFileStore(check).list(), "session after the swap");
        } finally {
          check.close();
        }
      } catch (error) {
        // Undo: the folder comes back and the database goes away, nothing is lost.
        removeDbFile(authDb);
        if (existsSync(plainBackup)) {
          if (existsSync(authDir) && folderIsEmpty(authDir)) rmdirSync(authDir);
          if (!existsSync(authDir)) renameSync(plainBackup, authDir);
        }
        throw new AuthMigrationError(
          `${error instanceof Error ? error.message : String(error)}; the session folder was put back`,
        );
      }
      progress(`auth: now in ${AUTH_DB_FILE}; the plain folder is ${plainBackup}`);
      return {
        outcome: ConversionOutcome.Converted,
        files: source.length,
        bytes: totalBytes(source),
        digest,
        authDb,
        plainBackup,
        durationMs: Date.now() - started,
      };
    } finally {
      rmSync(workDir, { recursive: true, force: true });
      await lock.release();
    }
  } finally {
    key.fill(0);
  }
}

/** `auth.sqlite` -> `auth/` with the current state of the database (rollback). */
export async function exportAuthToFolder(options: AuthMigrationOptions): Promise<AuthMigrationReport> {
  const started = Date.now();
  const progress = options.progress ?? (() => undefined);
  const now = options.now ?? (() => new Date());
  const authDir = join(options.stateDir, "auth");
  const authDb = join(options.stateDir, AUTH_DB_FILE);
  const master = options.keyProvider.masterKey();
  if (!master) throw new AuthMigrationError("No database key in the macOS Keychain (`wa db key restore`).");
  const key = deriveDbKey(master, DbPurpose.Auth);
  master.fill(0);
  try {
    await options.guard.assertStopped();
    const lock = await options.guard.hold();
    const exporting = `${authDir}.exporting`;
    try {
      const state = inspectDbFile(authDb);
      if (state === DbFileState.Missing || state === DbFileState.Empty)
        throw new AuthMigrationError(`No ${AUTH_DB_FILE}: the session is already a folder.`);
      if (!folderIsEmpty(authDir))
        throw new AuthMigrationError("auth/ is not empty: move it away before the rollback.");
      const rows = readAuthDb(authDb, key);
      const digest = authDigest(rows);
      rmSync(exporting, { recursive: true, force: true });
      mkdirSync(exporting, { mode: 0o700 });
      for (const row of rows) {
        if (!isSafeAuthFileName(row.name))
          throw new AuthMigrationError("unexpected entry name in the database");
        writeFileSync(join(exporting, row.name), row.data, { mode: 0o600, flag: "wx" });
      }
      const written = readAuthFolder(exporting);
      compareSets(rows, written, "exported session");
      progress(`auth: exported ${rows.length} files, verified byte for byte`);
      if (options.dryRun) {
        return {
          outcome: ConversionOutcome.WouldConvert,
          files: rows.length,
          bytes: totalBytes(rows),
          digest,
          authDb,
          plainBackup: null,
          durationMs: Date.now() - started,
        };
      }
      if (!(await lock.stillHeld()))
        throw new AuthMigrationError("the daemon lock was taken by another process");
      if (existsSync(authDir)) rmdirSync(authDir);
      renameSync(exporting, authDir);
      const keep = join(options.stateDir, "backups", `auth-sqlite-${stamp(now())}`);
      mkdirSync(keep, { recursive: true, mode: 0o700 });
      for (const suffix of ["", "-wal", "-shm"])
        if (existsSync(`${authDb}${suffix}`))
          renameSync(`${authDb}${suffix}`, join(keep, `${AUTH_DB_FILE}${suffix}`));
      progress(`auth: folder restored; the encrypted database was kept in ${keep}`);
      return {
        outcome: ConversionOutcome.Converted,
        files: rows.length,
        bytes: totalBytes(rows),
        digest,
        authDb: join(keep, AUTH_DB_FILE),
        plainBackup: null,
        durationMs: Date.now() - started,
      };
    } finally {
      rmSync(exporting, { recursive: true, force: true });
      await lock.release();
    }
  } finally {
    key.fill(0);
  }
}
