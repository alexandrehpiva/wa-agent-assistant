/**
 * Migration of the databases to SQLCipher 4 and back: `wa db encrypt` / `wa db decrypt`.
 *
 * Per database, with the daemon stopped and its lock held:
 * 1. open the source, checkpoint the WAL (TRUNCATE), run `integrity_check` and take a snapshot (schema version,
 *    per-table row counts, FTS5 index check);
 * 2. verified backup: `VACUUM INTO` to `backups/pre-<direction>-<date>/` (0700/0600), reopened and compared;
 * 3. working copy made FROM THE BACKUP (`<db>.converting`), `journal_mode=DELETE`, `rekey`, reopened with the
 *    new key and the same comparison; back to WAL;
 * 4. only then an atomic swap (`rename`) over the original file, with the lock still held, and a second check
 *    through the real open path (`openDatabase`). A failure after the swap restores the backup (automatic rollback).
 * `dryRun` performs steps 1 to 3 in a temporary folder inside the state dir and deletes everything at the end:
 * nothing in place changes.
 * Nothing here prints content, keys or per-conversation counts; only table names, numbers and paths.
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type DbKeyProvider, type DbPurpose, deriveDbKey } from "../core/db-key.js";
import type { SqlDatabase } from "../core/sql.js";
import {
  DbDriverName,
  DbFileState,
  inspectDbFile,
  openCipherFile,
  openDatabase,
  rekeyCipher,
} from "./db-driver.js";

export enum ConversionDirection {
  Encrypt = "encrypt",
  Decrypt = "decrypt",
}

export enum ConversionOutcome {
  Converted = "converted",
  WouldConvert = "would_convert",
  AlreadyDone = "already_done",
  Missing = "missing",
  RolledBack = "rolled_back",
  Failed = "failed",
}

export interface ConversionTarget {
  /** Short name for the report (`messages`, `agent`). */
  name: string;
  path: string;
  purpose: DbPurpose;
}

/** Daemon guard: checks that it is stopped and holds its lock during the migration. */
export interface DaemonGuard {
  /** Throws if the daemon is running. */
  assertStopped(): Promise<void>;
  /** Takes the lock (the daemon cannot start while we hold it). */
  hold(): Promise<HeldDaemonLock>;
}

export interface HeldDaemonLock {
  /** Do we still hold the lock? (Checked right before each file swap.) */
  stillHeld(): Promise<boolean>;
  release(): Promise<void>;
}

export interface ConversionOptions {
  direction: ConversionDirection;
  stateDir: string;
  targets: readonly ConversionTarget[];
  keyProvider: DbKeyProvider;
  guard: DaemonGuard;
  dryRun?: boolean;
  now?: () => Date;
  /** Progress line (no secrets, no content). */
  progress?: (line: string) => void;
}

export interface DbSnapshot {
  userVersion: number;
  tables: Record<string, number>;
  /** Result of the `integrity-check` of each FTS5 index (`ok` or the error message). */
  fts: Record<string, string>;
}

export interface TargetReport {
  name: string;
  path: string;
  before: DbFileState;
  after: DbFileState;
  outcome: ConversionOutcome;
  tables: number;
  rows: number;
  backupPath: string | null;
  durationMs: number;
  error?: string;
}

export interface ConversionReport {
  direction: ConversionDirection;
  dryRun: boolean;
  backupDir: string | null;
  targets: TargetReport[];
}

export class ConversionError extends Error {
  constructor(
    message: string,
    readonly report: ConversionReport,
  ) {
    super(message);
    this.name = "ConversionError";
  }
}

function stamp(date: Date): string {
  return date.toISOString().replace(/[:.]/g, "-");
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** Database snapshot: schema version, per-table row count and FTS5 index check. */
export function snapshotDatabase(db: SqlDatabase): DbSnapshot {
  const userVersion = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
  const rows = db
    .prepare(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all();
  const tables: Record<string, number> = {};
  const fts: Record<string, string> = {};
  for (const row of rows) {
    const name = String(row.name);
    tables[name] = Number(db.prepare(`SELECT count(*) AS n FROM ${quoteIdent(name)}`).get()?.n ?? 0);
    if (/^\s*CREATE\s+VIRTUAL\s+TABLE\b[\s\S]*\bUSING\s+fts5\b/i.test(String(row.sql ?? ""))) {
      try {
        db.prepare(`INSERT INTO ${quoteIdent(name)}(${quoteIdent(name)}) VALUES ('integrity-check')`).run();
        fts[name] = "ok";
      } catch (error) {
        fts[name] = error instanceof Error ? error.message : String(error);
      }
    }
  }
  return { userVersion, tables, fts };
}

function integrityOk(db: SqlDatabase): boolean {
  const row = db.prepare("PRAGMA integrity_check").get();
  return row?.integrity_check === "ok";
}

function sameSnapshot(a: DbSnapshot, b: DbSnapshot): string | null {
  if (a.userVersion !== b.userVersion) return `schema version ${a.userVersion} != ${b.userVersion}`;
  const names = new Set([...Object.keys(a.tables), ...Object.keys(b.tables)]);
  for (const name of names)
    if (a.tables[name] !== b.tables[name])
      return `row count of ${name}: ${a.tables[name] ?? "absent"} != ${b.tables[name] ?? "absent"}`;
  for (const name of new Set([...Object.keys(a.fts), ...Object.keys(b.fts)]))
    if ((a.fts[name] === "ok") !== (b.fts[name] === "ok")) return `full-text index ${name} check changed`;
  return null;
}

function removeSidecars(path: string): void {
  for (const suffix of ["-wal", "-shm", "-journal"]) rmSync(`${path}${suffix}`, { force: true });
}

function totalRows(snapshot: DbSnapshot): number {
  return Object.values(snapshot.tables).reduce((sum, n) => sum + n, 0);
}

/** Opens, checks and snapshots; always closes. Throws with a short sentence on a problem. */
function verifyFile(path: string, key: Uint8Array | null, what: string): DbSnapshot {
  const db = openCipherFile(path, key);
  try {
    if (!integrityOk(db)) throw new Error(`${what}: integrity_check failed`);
    return snapshotDatabase(db);
  } finally {
    db.close();
  }
}

export async function convertDatabases(options: ConversionOptions): Promise<ConversionReport> {
  const now = options.now ?? (() => new Date());
  const progress = options.progress ?? (() => undefined);
  const dryRun = options.dryRun ?? false;
  const encrypt = options.direction === ConversionDirection.Encrypt;
  const wanted = encrypt ? DbFileState.Encrypted : DbFileState.Plaintext;
  const report: ConversionReport = { direction: options.direction, dryRun, backupDir: null, targets: [] };

  const master = options.keyProvider.masterKey();
  if (!master)
    throw new ConversionError("No database key in the macOS Keychain. Run `wa db key init` first.", report);

  await options.guard.assertStopped();
  const lock = await options.guard.hold();
  const label = `${dryRun ? "dry-run" : "pre"}-${options.direction}-${stamp(now())}`;
  const workDir = dryRun ? join(options.stateDir, `.db-${label}`) : join(options.stateDir, "backups", label);
  try {
    mkdirSync(workDir, { recursive: true, mode: 0o700 });
    chmodSync(workDir, 0o700);
    if (!dryRun) report.backupDir = workDir;
    for (const target of options.targets) {
      const started = Date.now();
      const key = deriveDbKey(master, target.purpose);
      const before = inspectDbFile(target.path);
      const entry: TargetReport = {
        name: target.name,
        path: target.path,
        before,
        after: before,
        outcome: ConversionOutcome.Failed,
        tables: 0,
        rows: 0,
        backupPath: null,
        durationMs: 0,
      };
      report.targets.push(entry);
      try {
        if (before === DbFileState.Missing || before === DbFileState.Empty) {
          entry.outcome = ConversionOutcome.Missing;
          progress(`${target.name}: no database yet, nothing to do`);
          continue;
        }
        if (before === wanted) {
          // Already in the requested state: only confirm it opens with the Keychain key (or without a key).
          const snap = verifyFile(target.path, encrypt ? key : null, target.name);
          entry.tables = Object.keys(snap.tables).length;
          entry.rows = totalRows(snap);
          entry.outcome = ConversionOutcome.AlreadyDone;
          progress(`${target.name}: already ${wanted}, opens fine`);
          continue;
        }
        const sourceKey = encrypt ? null : key;
        const targetKey = encrypt ? key : null;

        // 1. Source: checkpoint, integrity, snapshot.
        const source = openCipherFile(target.path, sourceKey);
        let original: DbSnapshot;
        const backupPath = join(workDir, `${target.name}.sqlite`);
        try {
          const checkpoint = source.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
          if (Number(checkpoint?.busy ?? 0) !== 0)
            throw new Error("the database is busy (another process has it open)");
          if (!integrityOk(source)) throw new Error("integrity_check failed on the current database");
          original = snapshotDatabase(source);
          // 2. Backup from the source (same state as the source: plain text when encrypting).
          rmSync(backupPath, { force: true });
          source.prepare("VACUUM INTO ?").run(backupPath);
        } finally {
          source.close();
        }
        chmodSync(backupPath, 0o600);
        const backupSnap = verifyFile(backupPath, sourceKey, "backup");
        const backupDiff = sameSnapshot(original, backupSnap);
        if (backupDiff) throw new Error(`backup does not match the database (${backupDiff})`);
        if (!dryRun) entry.backupPath = backupPath;
        entry.tables = Object.keys(original.tables).length;
        entry.rows = totalRows(original);
        progress(`${target.name}: verified backup, ${entry.tables} tables, ${entry.rows} rows`);

        // 3. Working copy from the verified backup, key change and verification.
        const work = dryRun ? join(workDir, `${target.name}.converted.sqlite`) : `${target.path}.converting`;
        rmSync(work, { force: true });
        removeSidecars(work);
        copyFileSync(backupPath, work);
        chmodSync(work, 0o600);
        const converting = openCipherFile(work, sourceKey);
        try {
          converting.pragma("journal_mode = DELETE");
          rekeyCipher(converting, targetKey);
        } finally {
          converting.close();
        }
        const converted = openCipherFile(work, targetKey);
        try {
          if (!integrityOk(converted)) throw new Error("integrity_check failed on the converted copy");
          const diff = sameSnapshot(original, snapshotDatabase(converted));
          if (diff) throw new Error(`converted copy does not match (${diff})`);
          converted.pragma("journal_mode = WAL");
        } finally {
          converted.close();
        }
        removeSidecars(work);
        if (inspectDbFile(work) !== wanted) throw new Error(`converted copy is not ${wanted}`);

        if (dryRun) {
          entry.outcome = ConversionOutcome.WouldConvert;
          entry.after = wanted;
          progress(`${target.name}: dry run ok (would become ${wanted})`);
          continue;
        }

        // 4. Atomic swap, with the lock still held.
        if (!(await lock.stillHeld())) {
          rmSync(work, { force: true });
          throw new Error("the daemon lock was taken by another process; nothing was swapped");
        }
        removeSidecars(target.path);
        renameSync(work, target.path);
        chmodSync(target.path, 0o600);
        try {
          const real = openDatabase(target.path, {
            purpose: target.purpose,
            keyProvider: options.keyProvider,
            driver: DbDriverName.Cipher,
          });
          try {
            const diff = sameSnapshot(original, snapshotDatabase(real));
            if (diff) throw new Error(`database after the swap does not match (${diff})`);
          } finally {
            real.close();
          }
        } catch (error) {
          // Rollback: the verified backup goes back in place (atomic swap as well).
          const restoring = `${target.path}.restoring`;
          copyFileSync(backupPath, restoring);
          chmodSync(restoring, 0o600);
          removeSidecars(target.path);
          renameSync(restoring, target.path);
          entry.outcome = ConversionOutcome.RolledBack;
          entry.after = inspectDbFile(target.path);
          entry.error = error instanceof Error ? error.message : String(error);
          progress(`${target.name}: check after the swap failed, the backup was put back`);
          throw new ConversionError(`${target.name}: ${entry.error}; restored from ${backupPath}`, report);
        }
        entry.after = inspectDbFile(target.path);
        entry.outcome = ConversionOutcome.Converted;
        progress(`${target.name}: now ${entry.after}`);
      } catch (error) {
        if (error instanceof ConversionError) throw error;
        entry.error = error instanceof Error ? error.message : String(error);
        entry.after = inspectDbFile(target.path);
        rmSync(`${target.path}.converting`, { force: true });
        throw new ConversionError(`${target.name}: ${entry.error}; the database was not changed`, report);
      } finally {
        key.fill(0);
        entry.durationMs = Date.now() - started;
      }
    }
    return report;
  } finally {
    master.fill(0);
    if (dryRun) rmSync(workDir, { recursive: true, force: true });
    await lock.release();
  }
}

/** Lists the plain-text SQLite databases inside `backups/` (path and size only; never opens them). */
export function findPlaintextCopies(
  dir: string,
  list: (dir: string) => { path: string; size: number; isDir: boolean }[],
): { path: string; size: number }[] {
  const out: { path: string; size: number }[] = [];
  const walk = (current: string, depth: number): void => {
    if (depth > 4) return;
    for (const item of list(current)) {
      if (item.isDir) walk(item.path, depth + 1);
      else if (item.size > 0 && inspectDbFile(item.path) === DbFileState.Plaintext)
        out.push({ path: item.path, size: item.size });
    }
  };
  if (existsSync(dir)) walk(dir, 0);
  return out;
}
