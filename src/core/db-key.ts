/**
 * Key of the encrypted databases, pure part: purposes, HKDF derivation, fingerprint and the providers that hand the
 * master key to whoever opens a database. The real Keychain lives in `secrets/db-keychain.ts`.
 * One master key of 32 random bytes; each database uses the subkey HKDF-SHA256(master, fixed salt, purpose), so
 * changing the purpose never reuses the same key in two files.
 */
import { createHash, hkdfSync, randomBytes } from "node:crypto";

export const DB_KEY_BYTES = 32;
const HKDF_SALT = "wa-agent-assistant/db-key/v1";

/** Purpose of each encrypted database: it feeds the HKDF, so each file has its own subkey. */
export enum DbPurpose {
  Messages = "messages",
  Agent = "agent",
  /** Reserved for the WhatsApp session stored in a database. */
  Auth = "auth",
}

/** Port of the stored master key (Keychain): synchronous, because the stores open the database in the constructor. */
export interface DbKeyStore {
  /** The key (a fresh copy on each call), or `null` without an item. Throws `DbKeychainError` on failure. */
  read(): Buffer | null;
  write(key: Uint8Array): void;
  exists(): boolean;
  remove(): void;
}

export class DbKeychainError extends Error {
  constructor(
    readonly operation: "read" | "write" | "remove" | "exists",
    readonly exitCode: number | null,
  ) {
    super(`Keychain ${operation} of the database key failed (exit ${exitCode ?? "none"})`);
    this.name = "DbKeychainError";
  }
}

export function generateDbKey(): Buffer {
  return randomBytes(DB_KEY_BYTES);
}

/** 32-byte subkey of a database: HKDF-SHA256(master key, fixed salt, purpose). */
export function deriveDbKey(master: Uint8Array, purpose: DbPurpose): Buffer {
  if (master.length !== DB_KEY_BYTES) throw new Error("database master key must be 32 bytes");
  return Buffer.from(hkdfSync("sha256", master, HKDF_SALT, `sqlcipher:${purpose}`, DB_KEY_BYTES));
}

/** Public identifier of the key (not a secret): 8 hex chars of SHA-256 of a dedicated derivation. */
export function dbKeyFingerprint(master: Uint8Array): string {
  const tag = Buffer.from(hkdfSync("sha256", master, HKDF_SALT, "fingerprint", 16));
  return createHash("sha256").update(tag).digest("hex").slice(0, 8);
}

/** Whoever supplies the master key to whoever opens a database. Synchronous; throws when the Keychain fails. */
export interface DbKeyProvider {
  masterKey(): Buffer | null;
}

/** No key: the default for tests and for any process that did not register the Keychain. */
export const NO_DB_KEY: DbKeyProvider = { masterKey: () => null };

/** Provider with an in-memory cache: the Keychain is read once per process (presence and absence). */
export class CachedDbKeyProvider implements DbKeyProvider {
  private loaded = false;
  private key: Buffer | null = null;

  constructor(private readonly store: DbKeyStore) {}

  masterKey(): Buffer | null {
    if (!this.loaded) {
      this.key = this.store.read();
      this.loaded = true;
    }
    return this.key ? Buffer.from(this.key) : null;
  }

  /** Forgets the cache (after `wa db key init` in the same process). */
  reset(): void {
    this.key?.fill(0);
    this.key = null;
    this.loaded = false;
  }
}

/** Fixed in-memory key (tests and the migration, which already read the key). */
export function staticDbKey(master: Uint8Array | null): DbKeyProvider {
  const copy = master ? Buffer.from(master) : null;
  return { masterKey: () => (copy ? Buffer.from(copy) : null) };
}
