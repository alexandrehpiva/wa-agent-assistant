/** Fake Keychain for the database key: in memory, with injectable failure. Never touches the real Keychain. */
import { DbKeychainError, type DbKeyStore } from "../../src/core/db-key.js";

export class FakeDbKeyStore implements DbKeyStore {
  private key: Buffer | null = null;
  reads = 0;
  /** Simulated exit status of `security` for reads (e.g. locked Keychain). */
  failReadStatus: number | null = null;

  constructor(key?: Uint8Array) {
    if (key) this.key = Buffer.from(key);
  }

  read(): Buffer | null {
    this.reads += 1;
    if (this.failReadStatus !== null) throw new DbKeychainError("read", this.failReadStatus);
    return this.key ? Buffer.from(this.key) : null;
  }
  write(key: Uint8Array): void {
    this.key = Buffer.from(key);
  }
  exists(): boolean {
    return this.key !== null;
  }
  remove(): void {
    this.key = null;
  }
}
