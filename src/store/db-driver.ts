/**
 * Driver layer of the SQLite databases. The code above it uses only `SqlDatabase`/`SqlStatement` (the synchronous
 * subset of `node:sqlite` it already used); the default implementation is SQLite3 Multiple Ciphers
 * (`better-sqlite3-multiple-ciphers`, SQLCipher 4 format), which also opens plain-text databases. `WA_DB_DRIVER=node`
 * goes back to `node:sqlite` (plain text only), as a rollback without changing code.
 *
 * File opening (`openDatabase`), decided by the header, always failing closed:
 * - file with the `SQLite format 3` header -> plain text (compatible until a migration happens);
 * - file with any other content -> encrypted: asks the provider for the key; a missing or wrong key throws and
 *   NEVER creates a new database in its place;
 * - missing or empty file -> created encrypted if the Keychain has a key, otherwise plain text.
 * The key never appears in an error message or a log.
 */
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { type DbKeyProvider, type DbPurpose, deriveDbKey, NO_DB_KEY } from "../core/db-key.js";
import { EnvKey, processEnv } from "../core/env.js";
import type {
  SqlDatabase,
  SqlInputValue,
  SqlNamedParameters,
  SqlRow,
  SqlRunResult,
  SqlStatement,
} from "../core/sql.js";

export enum DbDriverName {
  Cipher = "sqlite3mc",
  Node = "node",
}

export const DB_DRIVER_ENV = EnvKey.DbDriver;

export enum DbFileState {
  Missing = "missing",
  Empty = "empty",
  Plaintext = "plaintext",
  Encrypted = "encrypted",
}

const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "latin1");

/** File state by header (reads 16 bytes; never opens it as a database). */
export function inspectDbFile(path: string): DbFileState {
  if (!existsSync(path)) return DbFileState.Missing;
  const size = statSync(path).size;
  if (size === 0) return DbFileState.Empty;
  const fd = openSync(path, "r");
  try {
    const head = Buffer.alloc(SQLITE_HEADER.length);
    const read = readSync(fd, head, 0, head.length, 0);
    return read === head.length && head.equals(SQLITE_HEADER) ? DbFileState.Plaintext : DbFileState.Encrypted;
  } finally {
    closeSync(fd);
  }
}

/** Encrypted database with no key available (Keychain without the item, locked, or erroring). */
export class DbLockedError extends Error {
  constructor(
    readonly path: string,
    readonly reason: "no_key" | "keychain_error" | "driver_without_cipher",
  ) {
    const why =
      reason === "no_key"
        ? "the database key is not in the macOS Keychain (service wa-agent-assistant.db)"
        : reason === "keychain_error"
          ? "the macOS Keychain could not be read (locked or unavailable)"
          : `${DB_DRIVER_ENV}=node cannot open encrypted databases`;
    super(`Database ${path} is encrypted and cannot be opened: ${why}. Run \`wa db status\`.`);
    this.name = "DbLockedError";
  }
}

/** The Keychain key does not open this database (changed key or corrupted file). */
export class DbKeyMismatchError extends Error {
  constructor(readonly path: string) {
    super(
      `Database ${path} did not open with the key in the macOS Keychain (wrong key or damaged file). Nothing was changed. Run \`wa db status\`.`,
    );
    this.name = "DbKeyMismatchError";
  }
}

// --- default key provider ------------------------------------------------------------------------------

let defaultKeyProvider: DbKeyProvider = NO_DB_KEY;

/** Registered once by the `wa` binary (real Keychain); tests and libraries stay with "no key". */
export function setDefaultDbKeyProvider(provider: DbKeyProvider): void {
  defaultKeyProvider = provider;
}

export function getDefaultDbKeyProvider(): DbKeyProvider {
  return defaultKeyProvider;
}

export function resolveDbDriverName(env: NodeJS.ProcessEnv = processEnv()): DbDriverName {
  return env[DB_DRIVER_ENV] === DbDriverName.Node ? DbDriverName.Node : DbDriverName.Cipher;
}

// --- SQLite3 Multiple Ciphers adapter -------------------------------------------------------------------

interface McStatement {
  readonly reader: boolean;
  run(...params: unknown[]): SqlRunResult;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

interface McDatabase {
  readonly open: boolean;
  readonly inTransaction: boolean;
  exec(sql: string): unknown;
  prepare(sql: string): McStatement;
  pragma(sql: string, options?: { simple?: boolean }): unknown;
  close(): unknown;
}

type McConstructor = new (
  path: string,
  options?: { readonly?: boolean; fileMustExist?: boolean },
) => McDatabase;

let mcConstructor: McConstructor | null = null;

/** Loads the native addon only when used (with `WA_DB_DRIVER=node` it is never loaded). */
function loadCipherDriver(): McConstructor {
  if (!mcConstructor) {
    const require = createRequire(import.meta.url);
    mcConstructor = require("better-sqlite3-multiple-ciphers") as McConstructor;
  }
  return mcConstructor;
}

/** Parameter names (`:x`, `@x`, `$x`) outside literals and comments. */
function namedParameters(sql: string): Set<string> {
  const stripped = sql
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/"(?:[^"]|"")*"/g, '""')
    .replace(/--[^\n]*/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "");
  const names = new Set<string>();
  for (const match of stripped.matchAll(/[:@$]([A-Za-z_][A-Za-z0-9_]*)/g)) names.add(match[1] as string);
  return names;
}

function isNamedObject(value: unknown): value is SqlNamedParameters {
  return typeof value === "object" && value !== null && !ArrayBuffer.isView(value);
}

/** A BLOB comes back as `Uint8Array` (as in `node:sqlite`), not `Buffer`: a view over the same memory. */
function plainBlobs(row: SqlRow): SqlRow {
  for (const [key, value] of Object.entries(row))
    if (Buffer.isBuffer(value))
      row[key] = new Uint8Array(value.buffer as ArrayBuffer, value.byteOffset, value.byteLength);
  return row;
}

function toMcValue(value: SqlInputValue, index: number): unknown {
  if (value === undefined)
    throw new TypeError(`Provided value cannot be bound to SQLite parameter ${index}.`);
  if (ArrayBuffer.isView(value) && !Buffer.isBuffer(value))
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  return value;
}

/**
 * SQLite3MC statement with the `node:sqlite` semantics: a missing named parameter becomes NULL (SQLite3MC
 * would refuse), an unknown name is an error and `get`/`all` on a write statement execute it (SQLite3MC
 * would refuse).
 */
class CipherStatement implements SqlStatement {
  private readonly names: Set<string>;

  constructor(
    private readonly inner: McStatement,
    sql: string,
  ) {
    this.names = namedParameters(sql);
  }

  private bind(params: (SqlInputValue | SqlNamedParameters)[]): unknown[] {
    const out: unknown[] = [];
    let position = 0;
    for (const param of params) {
      if (isNamedObject(param)) {
        const named: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(param)) {
          const bare = key.replace(/^[:@$]/, "");
          if (!this.names.has(bare)) throw new Error(`Unknown named parameter '${bare}'`);
          named[bare] = toMcValue(value, 0);
        }
        for (const name of this.names) if (!(name in named)) named[name] = null;
        out.push(named);
      } else {
        position += 1;
        out.push(toMcValue(param, position));
      }
    }
    return out;
  }

  run(...params: (SqlInputValue | SqlNamedParameters)[]): SqlRunResult {
    const result = this.inner.run(...this.bind(params));
    return { changes: result.changes, lastInsertRowid: result.lastInsertRowid };
  }

  get(...params: (SqlInputValue | SqlNamedParameters)[]): SqlRow | undefined {
    const args = this.bind(params);
    if (!this.inner.reader) {
      this.inner.run(...args);
      return undefined;
    }
    const row = this.inner.get(...args) as SqlRow | undefined;
    return row ? plainBlobs(row) : undefined;
  }

  all(...params: (SqlInputValue | SqlNamedParameters)[]): SqlRow[] {
    const args = this.bind(params);
    if (!this.inner.reader) {
      this.inner.run(...args);
      return [];
    }
    return (this.inner.all(...args) as SqlRow[]).map(plainBlobs);
  }
}

export class CipherDatabase implements SqlDatabase {
  constructor(private readonly inner: McDatabase) {}

  get isOpen(): boolean {
    return this.inner.open;
  }

  get isTransaction(): boolean {
    return this.inner.inTransaction;
  }

  exec(sql: string): void {
    this.inner.exec(sql);
  }

  prepare(sql: string): SqlStatement {
    return new CipherStatement(this.inner.prepare(sql), sql);
  }

  /** Raw PRAGMA (only for the cipher layer and the migration; everything else uses `exec`/`prepare`). */
  pragma(sql: string): unknown {
    return this.inner.pragma(sql);
  }

  close(): void {
    if (this.inner.open) this.inner.close();
  }
}

// --- opening ----------------------------------------------------------------------------------------------

export interface OpenDatabaseOptions {
  purpose: DbPurpose;
  readOnly?: boolean;
  keyProvider?: DbKeyProvider;
  driver?: DbDriverName;
}

/** SQLCipher 4 configuration (AES-256-CBC, HMAC-SHA512, compatible with the `sqlcipher` tool) and raw key. */
export function applyCipherKey(db: CipherDatabase, key: Uint8Array): void {
  db.pragma("cipher = 'sqlcipher'");
  db.pragma("legacy = 4");
  db.pragma(`key = "x'${Buffer.from(key).toString("hex")}'"`);
}

/** Configures the cipher for `rekey` (the counterpart of `applyCipherKey` used by the migration). */
export function rekeyCipher(db: CipherDatabase, key: Uint8Array | null): void {
  db.pragma("cipher = 'sqlcipher'");
  db.pragma("legacy = 4");
  db.pragma(key ? `rekey = "x'${Buffer.from(key).toString("hex")}'"` : "rekey = ''");
}

/** The addon exposes `code = "SQLITE_NOTADB"` for a wrong key or a file that is not a database; error text is never matched. */
function isNotADatabase(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "SQLITE_NOTADB";
}

/** Opens a SQLite file with SQLite3MC (encrypted with the subkey, or plain text without a key). */
export function openCipherFile(path: string, key: Uint8Array | null, readOnly = false): CipherDatabase {
  const Ctor = loadCipherDriver();
  const db = new CipherDatabase(new Ctor(path, readOnly ? { readonly: true, fileMustExist: true } : {}));
  try {
    if (key) applyCipherKey(db, key);
    // The key is only checked on the first page read: force it now so a bad key fails at open time.
    db.prepare("SELECT count(*) AS n FROM sqlite_master").get();
    return db;
  } catch (error) {
    db.close();
    if (key && isNotADatabase(error)) throw new DbKeyMismatchError(path);
    throw error;
  }
}

function readMasterKey(provider: DbKeyProvider, path: string): Buffer | null {
  try {
    return provider.masterKey();
  } catch {
    throw new DbLockedError(path, "keychain_error");
  }
}

/**
 * Opens a project database. `:memory:` is always plain text. For a file, decides by the header (see the top).
 * Throws `DbLockedError` (encrypted, no key) or `DbKeyMismatchError` (wrong key); never recreates the file.
 */
export function openDatabase(path: string, options: OpenDatabaseOptions): SqlDatabase {
  const driver = options.driver ?? resolveDbDriverName();
  const readOnly = options.readOnly ?? false;
  if (driver === DbDriverName.Node) {
    if (path !== ":memory:" && inspectDbFile(path) === DbFileState.Encrypted)
      throw new DbLockedError(path, "driver_without_cipher");
    return new DatabaseSync(path, readOnly ? { readOnly: true } : {});
  }
  if (path === ":memory:") return openCipherFile(path, null);
  const provider = options.keyProvider ?? defaultKeyProvider;
  const state = inspectDbFile(path);
  if (state === DbFileState.Plaintext) return openCipherFile(path, null, readOnly);
  if (state === DbFileState.Encrypted) {
    const master = readMasterKey(provider, path);
    if (!master) throw new DbLockedError(path, "no_key");
    const key = deriveDbKey(master, options.purpose);
    master.fill(0);
    try {
      return openCipherFile(path, key, readOnly);
    } finally {
      key.fill(0);
    }
  }
  // Missing or empty: encrypted when there is a key. An orphan WAL with an empty main file is ambiguous: try the
  // key and, if it does not fit, plain text (never discard the WAL).
  const master = readMasterKey(provider, path);
  if (!master) return openCipherFile(path, null, readOnly);
  const key = deriveDbKey(master, options.purpose);
  master.fill(0);
  try {
    return openCipherFile(path, key, readOnly);
  } catch (error) {
    if (error instanceof DbKeyMismatchError && existsSync(`${path}-wal`))
      return openCipherFile(path, null, readOnly);
    throw error;
  } finally {
    key.fill(0);
  }
}
