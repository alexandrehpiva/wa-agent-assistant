import { describe, expect, it } from "vitest";
import {
  CachedDbKeyProvider,
  DbKeychainError,
  DbPurpose,
  dbKeyFingerprint,
  deriveDbKey,
  generateDbKey,
} from "../../src/core/db-key.js";
import {
  DB_KEY_ACCOUNT,
  DB_KEY_SERVICE,
  formatRecoveryKey,
  MacDbKeychain,
  parseRecoveryKey,
} from "../../src/secrets/db-keychain.js";
import { base32Encode } from "../../src/secrets/totp.js";
import { FakeDbKeyStore } from "../helpers/fake-db-keychain.js";
import { FakeSecurityRunner } from "../helpers/fake-keychain.js";

describe("database key in the macOS Keychain (fake `security`)", () => {
  it("Given a new key, When it is written, Then it travels only on stdin of `security -i`, with no -A or -T, under wa-agent-assistant.db", () => {
    const runner = new FakeSecurityRunner();
    const keychain = new MacDbKeychain(runner.run);
    const key = generateDbKey();
    keychain.write(key);
    const text = base32Encode(key);
    expect(runner.calls[0]?.args).toEqual(["-i"]);
    expect(runner.allArgv()).not.toContain(text);
    const line = runner.calls[0]?.stdin ?? "";
    expect(line).toContain(`-s ${DB_KEY_SERVICE} -a ${DB_KEY_ACCOUNT}`);
    expect(line).not.toMatch(/\s-A(\s|$)/);
    expect(line).not.toMatch(/\s-T(\s|$)/);
    expect(keychain.read()?.equals(key)).toBe(true);
    expect(keychain.exists()).toBe(true);
  });

  it("Given no item, When read, Then null; Given a failing `security`, Then the error has only the operation and status", () => {
    const runner = new FakeSecurityRunner();
    const keychain = new MacDbKeychain(runner.run);
    expect(keychain.read()).toBeNull();
    const key = generateDbKey();
    runner.failStatus = 36;
    for (const act of [() => keychain.read(), () => keychain.write(key), () => keychain.exists()]) {
      try {
        act();
        expect.unreachable("should throw");
      } catch (error) {
        expect(error).toBeInstanceOf(DbKeychainError);
        expect((error as Error).message).not.toContain(base32Encode(key));
      }
    }
  });

  it("Given a key of the wrong size or a stored value that is not 32 bytes, When written or read, Then it refuses", () => {
    const runner = new FakeSecurityRunner();
    const keychain = new MacDbKeychain(runner.run);
    expect(() => keychain.write(new Uint8Array(16))).toThrow(DbKeychainError);
    runner.stored = base32Encode(new Uint8Array(20));
    expect(() => keychain.read()).toThrow(DbKeychainError);
  });

  it("Given one master key, When subkeys are derived per purpose, Then they differ from each other and from the master, and are stable", () => {
    const master = generateDbKey();
    const messages = deriveDbKey(master, DbPurpose.Messages);
    const agent = deriveDbKey(master, DbPurpose.Agent);
    expect(messages.equals(agent)).toBe(false);
    expect(messages.equals(master)).toBe(false);
    expect(deriveDbKey(master, DbPurpose.Messages).equals(messages)).toBe(true);
    expect(dbKeyFingerprint(master)).toMatch(/^[0-9a-f]{8}$/);
    expect(dbKeyFingerprint(master)).not.toBe(dbKeyFingerprint(generateDbKey()));
  });

  it("Given a recovery key, When typed back with spaces and lower case, Then the same key returns; When one character is wrong, Then it is refused", () => {
    const master = generateDbKey();
    const recovery = formatRecoveryKey(master);
    expect(recovery).toMatch(/^WAK1(-[A-Z2-7]{1,4})+$/);
    expect(parseRecoveryKey(recovery.toLowerCase().replace(/-/g, " "))?.equals(master)).toBe(true);
    const groups = recovery.split("-");
    const second = groups[2] ?? "";
    groups[2] = `${second[0] === "A" ? "B" : "A"}${second.slice(1)}`;
    expect(parseRecoveryKey(groups.join("-"))).toBeNull();
    expect(parseRecoveryKey("hello")).toBeNull();
  });

  it("Given the cached provider, When the key is asked many times, Then the Keychain is read once and copies are returned", () => {
    const store = new FakeDbKeyStore(generateDbKey());
    const provider = new CachedDbKeyProvider(store);
    const first = provider.masterKey();
    first?.fill(0);
    const second = provider.masterKey();
    expect(store.reads).toBe(1);
    expect(second?.every((b) => b === 0)).toBe(false);
    provider.reset();
    provider.masterKey();
    expect(store.reads).toBe(2);
  });
});
