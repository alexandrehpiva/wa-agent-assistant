/**
 * `wa db backup` and `wa db restore`.
 *
 * backup: consistent copy while the daemon is RUNNING, via `VACUUM INTO` on a read-only connection (it reads inside
 * a WAL read transaction: what was committed at the start is included, in-flight writes are not, and the
 * daemon is not blocked). An encrypted database produces an encrypted copy with the SAME subkey (the recovery key
 * opens everything; restoring is copying the file back). A still-plain database with a key in the Keychain: the
 * copy is encrypted right afterwards (`rekey` on the temporary file inside the 0700 destination folder); without
 * a key, the copy stays in plain text and the report says `encrypted: false` (`requireEncrypted` refuses before
 * writing). Each copy is reopened: `integrity_check`, schema version and tables equal to the source's; with the
 * daemon stopped, the counts must match exactly (while it runs they may have grown). A `manifest.json` (no
 * secrets) stores the SHA-256, size, counts and the key fingerprint.
 *
 * restore: only with the daemon stopped and the lock held; checks the manifest (SHA-256 and counts, reopening the
 * copy), keeps the current files in `backups/pre-restore-<date>/`, swaps atomically and checks through the real
 * open path; on failure, the current files are put back.
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { type DbKeyProvider, type DbPurpose, dbKeyFingerprint, deriveDbKey } from "../core/db-key.js";
import {
  DbDriverName,
  DbFileState,
  inspectDbFile,
  openCipherFile,
  openDatabase,
  rekeyCipher,
} from "./db-driver.js";
import { type ConversionTarget, type DaemonGuard, type DbSnapshot, snapshotDatabase } from "./db-encrypt.js";

export const BACKUP_MANIFEST = "manifest.json";
const MANIFEST_FORMAT = 1;

export interface BackupFileReport {
  name: string;
  purpose: DbPurpose;
  file: string;
  path: string;
  sourceState: DbFileState;
  encrypted: boolean;
  bytes: number;
  sha256: string;
  userVersion: number;
  tables: Record<string, number>;
  rows: number;
  integrity: "ok";
  durationMs: number;
}

export interface BackupReport {
  dir: string;
  createdAt: string;
  daemonRunning: boolean;
  keyFingerprint: string | null;
  allEncrypted: boolean;
  files: BackupFileReport[];
  skipped: { name: string; reason: string }[];
}

export interface BackupOptions {
  targets: readonly ConversionTarget[];
  destDir: string;
  keyProvider: DbKeyProvider;
  /** With the daemon stopped, the counts must match exactly. */
  daemonRunning: boolean;
  /** Refuses (before writing) when there is no key and the copy would come out in plain text. */
  requireEncrypted?: boolean;
  now?: () => Date;
  progress?: (line: string) => void;
}

export class BackupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackupError";
  }
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function rowsOf(snapshot: DbSnapshot): number {
  return Object.values(snapshot.tables).reduce((sum, n) => sum + n, 0);
}

function verifyCopy(path: string, key: Uint8Array | null): DbSnapshot {
  const db = openCipherFile(path, key);
  try {
    if (db.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok")
      throw new BackupError(`integrity_check failed on ${path}`);
    return snapshotDatabase(db);
  } finally {
    db.close();
  }
}

function sameShape(source: DbSnapshot, copy: DbSnapshot, exact: boolean): string | null {
  if (source.userVersion !== copy.userVersion) return "schema version differs";
  const a = Object.keys(source.tables).sort().join(",");
  const b = Object.keys(copy.tables).sort().join(",");
  if (a !== b) return "table list differs";
  if (exact)
    for (const [name, n] of Object.entries(source.tables))
      if (copy.tables[name] !== n) return `row count of ${name} differs`;
  for (const [name, result] of Object.entries(copy.fts))
    if (result !== "ok") return `full-text index ${name} check failed`;
  return null;
}

export function backupDatabases(options: BackupOptions): BackupReport {
  const now = options.now ?? (() => new Date());
  const progress = options.progress ?? (() => undefined);
  const master = options.keyProvider.masterKey();
  if (!master && options.requireEncrypted)
    throw new BackupError("No database key in the macOS Keychain: refusing to write a plain-text backup.");
  if (existsSync(options.destDir) && readdirSync(options.destDir).length > 0)
    throw new BackupError(`${options.destDir} is not empty: choose a new folder.`);
  mkdirSync(options.destDir, { recursive: true, mode: 0o700 });
  chmodSync(options.destDir, 0o700);
  const report: BackupReport = {
    dir: options.destDir,
    createdAt: now().toISOString(),
    daemonRunning: options.daemonRunning,
    keyFingerprint: master ? dbKeyFingerprint(master) : null,
    allEncrypted: true,
    files: [],
    skipped: [],
  };
  try {
    for (const target of options.targets) {
      const started = Date.now();
      const sourceState = inspectDbFile(target.path);
      if (sourceState === DbFileState.Missing || sourceState === DbFileState.Empty) {
        report.skipped.push({ name: target.name, reason: "no database yet" });
        continue;
      }
      if (sourceState === DbFileState.Encrypted && !master)
        throw new BackupError(`${target.name} is encrypted and there is no key in the Keychain.`);
      const key = master ? deriveDbKey(master, target.purpose) : null;
      const file = `${target.name}.sqlite`;
      const dest = join(options.destDir, file);
      try {
        const source = openDatabase(target.path, {
          purpose: target.purpose,
          readOnly: true,
          keyProvider: options.keyProvider,
          driver: DbDriverName.Cipher,
        });
        let sourceSnap: DbSnapshot;
        try {
          sourceSnap = snapshotDatabase(source);
          const into = sourceState === DbFileState.Plaintext && key ? `${dest}.plain-tmp` : dest;
          source.prepare("VACUUM INTO ?").run(into);
        } finally {
          source.close();
        }
        if (sourceState === DbFileState.Plaintext && key) {
          const tmp = `${dest}.plain-tmp`;
          const db = openCipherFile(tmp, null);
          try {
            db.pragma("journal_mode = DELETE");
            rekeyCipher(db, key);
          } finally {
            db.close();
          }
          renameSync(tmp, dest);
        }
        chmodSync(dest, 0o600);
        const encrypted = inspectDbFile(dest) === DbFileState.Encrypted;
        if (key && !encrypted) throw new BackupError(`${target.name}: the copy is not encrypted`);
        const copySnap = verifyCopy(dest, encrypted ? key : null);
        const diff = sameShape(sourceSnap, copySnap, !options.daemonRunning);
        if (diff) throw new BackupError(`${target.name}: ${diff}`);
        const entry: BackupFileReport = {
          name: target.name,
          purpose: target.purpose,
          file,
          path: dest,
          sourceState,
          encrypted,
          bytes: statSync(dest).size,
          sha256: sha256File(dest),
          userVersion: copySnap.userVersion,
          tables: copySnap.tables,
          rows: rowsOf(copySnap),
          integrity: "ok",
          durationMs: Date.now() - started,
        };
        report.files.push(entry);
        if (!encrypted) report.allEncrypted = false;
        progress(`${target.name}: ok (${encrypted ? "encrypted" : "PLAIN TEXT"}, ${entry.rows} rows)`);
      } finally {
        key?.fill(0);
        rmSync(`${dest}.plain-tmp`, { force: true });
      }
    }
    if (report.files.length === 0) report.allEncrypted = false;
    const manifest = {
      format: MANIFEST_FORMAT,
      ...report,
      files: report.files.map(({ path: _p, ...rest }) => rest),
    };
    const manifestPath = join(options.destDir, BACKUP_MANIFEST);
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    return report;
  } catch (error) {
    // Nothing half-done: an incomplete copy must not look like a good backup.
    rmSync(options.destDir, { recursive: true, force: true });
    throw error;
  } finally {
    master?.fill(0);
  }
}

// --- restore -------------------------------------------------------------------------------------------------

interface ManifestFile {
  name: string;
  purpose: DbPurpose;
  file: string;
  encrypted: boolean;
  sha256: string;
  userVersion: number;
  tables: Record<string, number>;
}

export interface RestoreOptions {
  fromDir: string;
  stateDir: string;
  targets: readonly ConversionTarget[];
  keyProvider: DbKeyProvider;
  guard: DaemonGuard;
  now?: () => Date;
  progress?: (line: string) => void;
}

export interface RestoreReport {
  fromDir: string;
  savedCurrentTo: string;
  restored: { name: string; path: string; encrypted: boolean; rows: number }[];
}

function readManifest(dir: string): ManifestFile[] {
  const path = join(dir, BACKUP_MANIFEST);
  if (!existsSync(path)) throw new BackupError(`${path} not found: not a \`wa db backup\` folder.`);
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { format?: number; files?: ManifestFile[] };
  if (parsed.format !== MANIFEST_FORMAT || !Array.isArray(parsed.files))
    throw new BackupError("unknown backup manifest format");
  for (const f of parsed.files)
    if (!/^[a-z]+\.sqlite$/.test(f.file)) throw new BackupError("unexpected file name in the manifest");
  return parsed.files;
}

export async function restoreDatabases(options: RestoreOptions): Promise<RestoreReport> {
  const now = options.now ?? (() => new Date());
  const progress = options.progress ?? (() => undefined);
  const manifest = readManifest(options.fromDir);
  const chosen = options.targets
    .map((target) => ({ target, entry: manifest.find((m) => m.name === target.name) }))
    .filter((x): x is { target: ConversionTarget; entry: ManifestFile } => x.entry !== undefined);
  if (chosen.length === 0) throw new BackupError("the backup has none of the requested databases");
  const master = options.keyProvider.masterKey();
  try {
    // 1. Check every copy before touching anything.
    for (const { target, entry } of chosen) {
      const path = join(options.fromDir, entry.file);
      if (sha256File(path) !== entry.sha256)
        throw new BackupError(`${entry.file}: SHA-256 differs from the manifest`);
      if (entry.encrypted && !master)
        throw new BackupError(`${entry.file} is encrypted and there is no key.`);
      const key = entry.encrypted && master ? deriveDbKey(master, target.purpose) : null;
      try {
        const snap = verifyCopy(path, key);
        if (snap.userVersion !== entry.userVersion)
          throw new BackupError(`${entry.file}: schema version differs`);
        for (const [name, n] of Object.entries(entry.tables))
          if (snap.tables[name] !== n) throw new BackupError(`${entry.file}: row count of ${name} differs`);
      } finally {
        key?.fill(0);
      }
    }
    progress(`backup verified (${chosen.length} file(s))`);

    await options.guard.assertStopped();
    const lock = await options.guard.hold();
    const saved = join(
      options.stateDir,
      "backups",
      `pre-restore-${now().toISOString().replace(/[:.]/g, "-")}`,
    );
    const report: RestoreReport = { fromDir: options.fromDir, savedCurrentTo: saved, restored: [] };
    const moved: { from: string; to: string }[] = [];
    try {
      if (!(await lock.stillHeld())) throw new BackupError("the daemon lock was taken by another process");
      mkdirSync(saved, { recursive: true, mode: 0o700 });
      for (const { target } of chosen)
        for (const suffix of ["", "-wal", "-shm"]) {
          const from = `${target.path}${suffix}`;
          if (!existsSync(from)) continue;
          const to = join(saved, `${target.name}.sqlite${suffix}`);
          renameSync(from, to);
          moved.push({ from, to });
        }
      for (const { target, entry } of chosen) {
        const tmp = `${target.path}.restoring`;
        copyFileSync(join(options.fromDir, entry.file), tmp);
        chmodSync(tmp, 0o600);
        renameSync(tmp, target.path);
        const db = openDatabase(target.path, {
          purpose: target.purpose,
          keyProvider: options.keyProvider,
          driver: DbDriverName.Cipher,
        });
        try {
          const snap = snapshotDatabase(db);
          for (const [name, n] of Object.entries(entry.tables))
            if (snap.tables[name] !== n)
              throw new BackupError(`${target.name}: row count of ${name} differs after restore`);
          report.restored.push({
            name: target.name,
            path: target.path,
            encrypted: entry.encrypted,
            rows: Object.values(snap.tables).reduce((s, n) => s + n, 0),
          });
        } finally {
          db.close();
        }
        progress(`${target.name}: restored`);
      }
      return report;
    } catch (error) {
      for (const { target } of chosen) {
        for (const suffix of ["", "-wal", "-shm", ".restoring"])
          rmSync(`${target.path}${suffix}`, { force: true });
      }
      for (const { from, to } of moved) renameSync(to, from);
      throw new BackupError(
        `${error instanceof Error ? error.message : String(error)}; the current databases were put back`,
      );
    } finally {
      await lock.release();
    }
  } finally {
    master?.fill(0);
  }
}
