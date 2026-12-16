/**
 * File-backed secret stores for systems without a keychain (Linux, WSL2). One file per secret in a private
 * directory (0700): `totp.seed`, `db.key`, `ninerouter.key`, each 0600, holding the SAME text the macOS Keychain
 * holds (base32 for the seed and the database key, base64 of the UTF-8 for the 9router key).
 * - Not encrypted at rest: protection is only the permission bits, so any process of the same user can read it.
 *   Callers show `storageNotice` (see `secret-backends.ts`) whenever they write.
 * - Writes are atomic: a temporary file in the same directory is created 0600 (`wx`) and renamed over the target.
 * - Reads always hit the disk (no cache, like the Keychain); a file more open than 0600 is tightened first.
 * - `exists()` never reads the content. `remove()` only unlinks: the content is not overwritten first, because
 *   on journaling or copy-on-write filesystems an overwrite gives no guarantee.
 * - Errors are the same typed errors the macOS backends throw and never carry the content or a path.
 * The secret never goes through argv: it is only written to and read from the file descriptor.
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DB_KEY_BYTES, DbKeychainError, type DbKeyStore } from "../core/db-key.js";
import { KeychainError, type SeedKeychain } from "./keychain.js";
import type { NineRouterKeyStore } from "./ninerouter-keychain.js";
import { base32Decode, base32Encode } from "./totp.js";

export const SEED_FILE_NAME = "totp.seed";
export const DB_KEY_FILE_NAME = "db.key";
export const NINEROUTER_KEY_FILE_NAME = "ninerouter.key";
export const SECRETS_DIR_MODE = 0o700;
export const SECRET_FILE_MODE = 0o600;

const BASE32_ONLY = /^[A-Z2-7]+$/;
const SAFE_B64 = /^[A-Za-z0-9+/]+=*$/;
const MAX_KEY_CHARS = 512;
const GROUP_OTHER_BITS = 0o077;

type Operation = "read" | "write" | "remove" | "exists";

/** Filesystem operations the store uses; injectable so tests can fail one step. */
export interface SecretFileOps {
  rename: (from: string, to: string) => void;
  writeFile: (path: string, data: string, mode: number) => void;
}

const defaultOps: SecretFileOps = {
  rename: renameSync,
  // `wx` creates the file already with the mask, so it is never readable by others, not even briefly.
  writeFile: (path, data, mode) => writeFileSync(path, data, { mode, flag: "wx" }),
};

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

/** One secret in one file; knows nothing about the format (the stores below do). */
export class SecretFile {
  constructor(
    private readonly dir: string,
    private readonly name: string,
    private readonly fail: (operation: Operation) => Error,
    private readonly ops: SecretFileOps = defaultOps,
  ) {}

  private get path(): string {
    return join(this.dir, this.name);
  }

  /** The raw text, or `null` when the file does not exist. */
  read(): string | null {
    try {
      const info = statSync(this.path);
      if (!info.isFile()) throw this.fail("read");
      if ((info.mode & GROUP_OTHER_BITS) !== 0) chmodSync(this.path, SECRET_FILE_MODE);
      return readFileSync(this.path, "utf8");
    } catch (error) {
      if (isMissing(error)) return null;
      throw error instanceof KeychainError || error instanceof DbKeychainError ? error : this.fail("read");
    }
  }

  write(text: string): void {
    const temp = join(this.dir, `.${this.name}.${process.pid}.${Date.now().toString(36)}.tmp`);
    try {
      mkdirSync(this.dir, { recursive: true, mode: SECRETS_DIR_MODE });
      if ((statSync(this.dir).mode & GROUP_OTHER_BITS) !== 0) chmodSync(this.dir, SECRETS_DIR_MODE);
      this.ops.writeFile(temp, `${text}\n`, SECRET_FILE_MODE);
      chmodSync(temp, SECRET_FILE_MODE);
      this.ops.rename(temp, this.path);
    } catch {
      try {
        unlinkSync(temp);
      } catch {
        // The temporary file may not exist; nothing else to clean.
      }
      throw this.fail("write");
    }
  }

  exists(): boolean {
    try {
      return statSync(this.path).isFile();
    } catch (error) {
      if (isMissing(error)) return false;
      throw this.fail("exists");
    }
  }

  remove(): void {
    try {
      unlinkSync(this.path);
    } catch (error) {
      if (!isMissing(error)) throw this.fail("remove");
    }
  }
}

export class FileSeedStore implements SeedKeychain {
  private readonly file: SecretFile;

  constructor(secretsDir: string, ops?: SecretFileOps) {
    this.file = new SecretFile(secretsDir, SEED_FILE_NAME, (op) => new KeychainError(op, null), ops);
  }

  read(): Buffer | null {
    const text = this.file.read();
    if (text === null) return null;
    const seed = base32Decode(text.trim());
    if (!seed) throw new KeychainError("read", null);
    return seed;
  }

  write(seed: Uint8Array): void {
    const text = base32Encode(seed);
    if (!BASE32_ONLY.test(text)) throw new KeychainError("write", null);
    this.file.write(text);
  }

  exists(): boolean {
    return this.file.exists();
  }

  remove(): void {
    this.file.remove();
  }
}

export class FileDbKeyStore implements DbKeyStore {
  private readonly file: SecretFile;

  constructor(secretsDir: string, ops?: SecretFileOps) {
    this.file = new SecretFile(secretsDir, DB_KEY_FILE_NAME, (op) => new DbKeychainError(op, null), ops);
  }

  read(): Buffer | null {
    const text = this.file.read();
    if (text === null) return null;
    const key = base32Decode(text.trim());
    if (!key || key.length !== DB_KEY_BYTES) throw new DbKeychainError("read", null);
    return key;
  }

  write(key: Uint8Array): void {
    if (key.length !== DB_KEY_BYTES) throw new DbKeychainError("write", null);
    const text = base32Encode(key);
    if (!BASE32_ONLY.test(text)) throw new DbKeychainError("write", null);
    this.file.write(text);
  }

  exists(): boolean {
    return this.file.exists();
  }

  remove(): void {
    this.file.remove();
  }
}

export class FileNineRouterKeyStore implements NineRouterKeyStore {
  private readonly file: SecretFile;

  constructor(secretsDir: string, ops?: SecretFileOps) {
    this.file = new SecretFile(
      secretsDir,
      NINEROUTER_KEY_FILE_NAME,
      (op) => new KeychainError(op, null),
      ops,
    );
  }

  read(): string | null {
    const stored = this.file.read()?.trim();
    if (stored === undefined) return null;
    if (!SAFE_B64.test(stored)) throw new KeychainError("read", null);
    const text = Buffer.from(stored, "base64").toString("utf8");
    if (text.length === 0 || text.length > MAX_KEY_CHARS) throw new KeychainError("read", null);
    return text;
  }

  write(apiKey: string): void {
    if (apiKey.length === 0 || apiKey.length > MAX_KEY_CHARS) throw new KeychainError("write", null);
    if (apiKey.includes("\n") || apiKey.includes("\r") || apiKey.includes("\u0000"))
      throw new KeychainError("write", null);
    const stored = Buffer.from(apiKey, "utf8").toString("base64");
    if (!SAFE_B64.test(stored)) throw new KeychainError("write", null);
    this.file.write(stored);
  }

  exists(): boolean {
    return this.file.exists();
  }

  remove(): void {
    this.file.remove();
  }
}
