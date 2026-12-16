import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DB_KEY_BYTES, DbKeychainError } from "../../src/core/db-key.js";
import {
  DB_KEY_FILE_NAME,
  FileDbKeyStore,
  FileNineRouterKeyStore,
  FileSeedStore,
  NINEROUTER_KEY_FILE_NAME,
  SEED_FILE_NAME,
  type SecretFileOps,
} from "../../src/secrets/file-secret-store.js";
import { KeychainError } from "../../src/secrets/keychain.js";
import { base32Decode, base32Encode } from "../../src/secrets/totp.js";

const SEED = Buffer.from("synthetic-seed-0001!", "ascii");
const DB_KEY = Buffer.alloc(DB_KEY_BYTES, 7);
const GATEWAY_VALUE = "synthetic gateway value one";

let root: string;
let dir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "wa-sec-"));
  dir = join(root, "secrets");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const mode = (path: string) => statSync(path).mode & 0o777;
const failing = (step: keyof SecretFileOps): SecretFileOps => ({
  rename: (from, to) => {
    if (step === "rename") throw new Error(`boom ${to}`);
    renameSync(from, to);
  },
  writeFile: (path, data, fileMode) => {
    if (step === "writeFile") {
      writeFileSync(path, data.slice(0, 3), { mode: fileMode, flag: "wx" });
      throw new Error("disk full");
    }
    writeFileSync(path, data, { mode: fileMode, flag: "wx" });
  },
});

describe("file-backed secret stores", () => {
  it("Given a seed, When written, Then the directory is 0700, the file 0600 and the text is the macOS base32 format", () => {
    const store = new FileSeedStore(dir);
    store.write(SEED);

    expect(mode(dir)).toBe(0o700);
    expect(mode(join(dir, SEED_FILE_NAME))).toBe(0o600);
    const onDisk = readFileSync(join(dir, SEED_FILE_NAME), "utf8");
    expect(onDisk.trim()).toBe(base32Encode(SEED));
    expect(base32Decode(onDisk.trim())?.equals(SEED)).toBe(true);
    expect(store.read()?.equals(SEED)).toBe(true);
  });

  it("Given a database key, When written and read back, Then it round-trips in base32 with 0600", () => {
    const store = new FileDbKeyStore(dir);
    store.write(DB_KEY);

    expect(mode(join(dir, DB_KEY_FILE_NAME))).toBe(0o600);
    expect(readFileSync(join(dir, DB_KEY_FILE_NAME), "utf8").trim()).toBe(base32Encode(DB_KEY));
    expect(store.read()?.equals(DB_KEY)).toBe(true);
  });

  it("Given an API key, When written and read back, Then it is stored as the base64 of its UTF-8 with 0600", () => {
    const store = new FileNineRouterKeyStore(dir);
    store.write(GATEWAY_VALUE);

    expect(mode(join(dir, NINEROUTER_KEY_FILE_NAME))).toBe(0o600);
    expect(readFileSync(join(dir, NINEROUTER_KEY_FILE_NAME), "utf8").trim()).toBe(
      Buffer.from(GATEWAY_VALUE, "utf8").toString("base64"),
    );
    expect(store.read()).toBe(GATEWAY_VALUE);
  });

  it("Given no file, When reading and checking, Then read is null, exists is false and remove is a no-op", () => {
    const store = new FileSeedStore(dir);
    expect(store.read()).toBeNull();
    expect(store.exists()).toBe(false);
    expect(() => store.remove()).not.toThrow();
  });

  it("Given a stored seed, When exists and remove run, Then exists does not need to parse the content and remove deletes the file", () => {
    const store = new FileSeedStore(dir);
    store.write(SEED);
    writeFileSync(join(dir, SEED_FILE_NAME), "not base32 at all !!", { mode: 0o600 });

    expect(store.exists()).toBe(true);
    store.remove();
    expect(store.exists()).toBe(false);
  });

  it("Given a file changed on disk, When read again, Then the new value is returned (no cache)", () => {
    const store = new FileNineRouterKeyStore(dir);
    store.write(GATEWAY_VALUE);
    expect(store.read()).toBe(GATEWAY_VALUE);
    store.write("another-key");
    expect(store.read()).toBe("another-key");
  });

  it("Given a directory and a file more open than expected, When written and read, Then both are tightened", () => {
    mkdirSync(dir, { mode: 0o755 });
    chmodSync(dir, 0o755);
    const store = new FileSeedStore(dir);
    store.write(SEED);
    expect(mode(dir)).toBe(0o700);

    chmodSync(join(dir, SEED_FILE_NAME), 0o644);
    store.read();
    expect(mode(join(dir, SEED_FILE_NAME))).toBe(0o600);
  });

  it("Given an invalid stored seed, When read, Then it throws KeychainError without the content or the path", () => {
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, SEED_FILE_NAME), "secret-looking-text!", { mode: 0o600 });

    const error = (() => {
      try {
        new FileSeedStore(dir).read();
      } catch (e) {
        return e as Error;
      }
      return null;
    })();

    expect(error).toBeInstanceOf(KeychainError);
    expect(error?.message).not.toContain("secret-looking");
    expect(error?.message).not.toContain(dir);
  });

  it("Given a database key of the wrong size, When written or read, Then DbKeychainError is thrown", () => {
    const store = new FileDbKeyStore(dir);
    expect(() => store.write(Buffer.alloc(16))).toThrow(DbKeychainError);
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, DB_KEY_FILE_NAME), `${base32Encode(Buffer.alloc(16, 1))}\n`, { mode: 0o600 });
    expect(() => store.read()).toThrow(DbKeychainError);
  });

  it("Given an unacceptable API key, When written, Then the same limits as the Keychain apply", () => {
    const store = new FileNineRouterKeyStore(dir);
    expect(() => store.write("")).toThrow(KeychainError);
    expect(() => store.write("a\nb")).toThrow(KeychainError);
    expect(() => store.write("x".repeat(513))).toThrow(KeychainError);
    expect(store.exists()).toBe(false);
  });

  for (const step of ["writeFile", "rename"] as const) {
    it(`Given a failure at ${step}, When replacing an existing seed, Then the old file is intact, no temp file remains and the error has no secret`, () => {
      new FileSeedStore(dir).write(SEED);
      const before = readFileSync(join(dir, SEED_FILE_NAME), "utf8");

      const error = (() => {
        try {
          new FileSeedStore(dir, failing(step)).write(Buffer.from("another-seed-00000!", "ascii"));
        } catch (e) {
          return e as Error;
        }
        return null;
      })();

      expect(error).toBeInstanceOf(KeychainError);
      expect(error?.message).not.toContain(dir);
      expect(readFileSync(join(dir, SEED_FILE_NAME), "utf8")).toBe(before);
      expect(readdirSync(dir)).toEqual([SEED_FILE_NAME]);
    });
  }

  it("Given a failure on the first write, When it fails, Then no partial secret file exists", () => {
    expect(() => new FileSeedStore(dir, failing("rename")).write(SEED)).toThrow(KeychainError);
    expect(readdirSync(dir)).toEqual([]);
  });
});
