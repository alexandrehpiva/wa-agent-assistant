import { describe, expect, it } from "vitest";
import {
  KEYCHAIN_ACCOUNT,
  KEYCHAIN_SERVICE,
  KeychainError,
  MacKeychain,
} from "../../src/secrets/keychain.js";
import { base32Encode, generateSeed } from "../../src/secrets/totp.js";
import { FakeSecurityRunner } from "../helpers/fake-keychain.js";

describe("macOS Keychain adapter (fake `security`; real behavior is [unverified] until spike S-T1)", () => {
  it("given a seed, when it is written, then it travels only on stdin of `security -i` and never in argv", () => {
    const runner = new FakeSecurityRunner();
    const keychain = new MacKeychain(runner.run);
    const seed = generateSeed();
    keychain.write(seed);
    const text = base32Encode(seed);
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]?.args).toEqual(["-i"]);
    expect(runner.allArgv()).not.toContain(text);
    expect(runner.calls[0]?.stdin).toContain(text);
    expect(runner.calls[0]?.stdin).toContain(`-s ${KEYCHAIN_SERVICE} -a ${KEYCHAIN_ACCOUNT}`);
  });

  it("given a stored seed, when read, then the same bytes come back and the seed is not in argv", () => {
    const runner = new FakeSecurityRunner();
    const keychain = new MacKeychain(runner.run);
    const seed = generateSeed();
    keychain.write(seed);
    expect(keychain.read()?.equals(seed)).toBe(true);
    expect(runner.allArgv()).not.toContain(base32Encode(seed));
    expect(keychain.exists()).toBe(true);
  });

  it("given no item, when read, then null; and exists is false", () => {
    const keychain = new MacKeychain(new FakeSecurityRunner().run);
    expect(keychain.read()).toBeNull();
    expect(keychain.exists()).toBe(false);
  });

  it("given a failing `security`, when reading or writing, then the error carries only an operation and status, never output", () => {
    const runner = new FakeSecurityRunner();
    const seed = generateSeed();
    runner.failStatus = 1;
    const keychain = new MacKeychain(runner.run);
    for (const act of [() => keychain.read(), () => keychain.write(seed), () => keychain.exists()]) {
      try {
        act();
        expect.unreachable("should throw");
      } catch (error) {
        expect(error).toBeInstanceOf(KeychainError);
        expect(String((error as Error).message)).not.toContain(base32Encode(seed));
      }
    }
  });

  it("given a removal, when the item exists or not, then it is deleted and a missing item is not an error", () => {
    const runner = new FakeSecurityRunner();
    const keychain = new MacKeychain(runner.run);
    keychain.write(generateSeed());
    keychain.remove();
    expect(keychain.exists()).toBe(false);
    expect(() => keychain.remove()).not.toThrow();
  });
});
