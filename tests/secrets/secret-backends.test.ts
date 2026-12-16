import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PlatformKind } from "../../src/core/platform.js";
import { setLocale } from "../../src/i18n/index.js";
import { MacDbKeychain } from "../../src/secrets/db-keychain.js";
import {
  FileDbKeyStore,
  FileNineRouterKeyStore,
  FileSeedStore,
} from "../../src/secrets/file-secret-store.js";
import { MacKeychain } from "../../src/secrets/keychain.js";
import { MacNineRouterKeychain } from "../../src/secrets/ninerouter-keychain.js";
import {
  createDbKeyStore,
  createNineRouterKeyStore,
  createSeedStore,
  lazyStore,
  secretBackendOptions,
  secretsDirOf,
  storageNotice,
} from "../../src/secrets/secret-backends.js";
import {
  describeSecretStorage,
  SecretCheckStatus,
  SecretStorageBackend,
} from "../../src/secrets/secret-storage-report.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "wa-sec-"));
  setLocale("en-US");
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  setLocale("en-US");
});

const opts = (kind: PlatformKind) => ({ kind, secretsDir: join(root, "secrets") });

describe("secret backend factory", () => {
  it("Given macos or other, When the stores are created, Then they are the Keychain classes", () => {
    for (const kind of ["macos", "other"] as const) {
      expect(createSeedStore(opts(kind))).toBeInstanceOf(MacKeychain);
      expect(createDbKeyStore(opts(kind))).toBeInstanceOf(MacDbKeychain);
      expect(createNineRouterKeyStore(opts(kind))).toBeInstanceOf(MacNineRouterKeychain);
    }
  });

  it("Given linux or wsl, When the stores are created, Then they are the file classes", () => {
    for (const kind of ["linux", "wsl"] as const) {
      expect(createSeedStore(opts(kind))).toBeInstanceOf(FileSeedStore);
      expect(createDbKeyStore(opts(kind))).toBeInstanceOf(FileDbKeyStore);
      expect(createNineRouterKeyStore(opts(kind))).toBeInstanceOf(FileNineRouterKeyStore);
    }
  });

  it("Given a state directory, When options are built, Then the secrets directory is <state>/secrets", () => {
    expect(secretsDirOf("/home/alice/.wa-agent")).toBe("/home/alice/.wa-agent/secrets");
    expect(secretBackendOptions("/home/alice/.wa-agent", "linux")).toEqual({
      kind: "linux",
      secretsDir: "/home/alice/.wa-agent/secrets",
    });
  });

  it("Given a lazy store, When nothing is used, Then the factory never runs; on first use it runs once", () => {
    let made = 0;
    const store = lazyStore(() => {
      made += 1;
      return new FileSeedStore(join(root, "secrets"));
    });
    expect(made).toBe(0);
    expect(store.exists()).toBe(false);
    expect(store.read()).toBeNull();
    expect(made).toBe(1);
  });
});

describe("storage notice", () => {
  it("Given the file backend, When asked in en-US and pt-BR, Then it says not encrypted, 0600 and the directory", () => {
    const en = storageNotice(opts("linux"));
    expect(en).toContain("NOT encrypted");
    expect(en).toContain("0600");
    expect(en).toContain(join(root, "secrets"));
    expect(en).toContain("/mnt/c");
    setLocale("pt-BR");
    const pt = storageNotice(opts("wsl"));
    expect(pt).toContain("NÃO são criptografados");
    expect(pt).toContain(join(root, "secrets"));
  });

  it("Given the Keychain platforms, When asked, Then there is no notice", () => {
    expect(storageNotice(opts("macos"))).toBeNull();
    expect(storageNotice(opts("other"))).toBeNull();
  });
});

describe("describeSecretStorage", () => {
  it("Given macos, When described, Then the backend is the Keychain and all is ok", () => {
    const report = describeSecretStorage(opts("macos"));
    expect(report.backend).toBe(SecretStorageBackend.Keychain);
    expect(report.status).toBe(SecretCheckStatus.Ok);
  });

  it("Given linux with no directory yet, When described, Then it is ok and says it is created on first save", () => {
    const report = describeSecretStorage(opts("linux"));
    expect(report.backend).toBe(SecretStorageBackend.File);
    expect(report.status).toBe(SecretCheckStatus.Ok);
    expect(report.checks.map((c) => c.message).join(" ")).toContain("does not exist yet");
  });

  it("Given correct modes, When described, Then ok", () => {
    new FileSeedStore(join(root, "secrets")).write(Buffer.from("synthetic-seed-0001!", "ascii"));
    const report = describeSecretStorage(opts("linux"));
    expect(report.status).toBe(SecretCheckStatus.Ok);
    expect(report.checks.map((c) => c.message).join(" ")).toContain("0700");
  });

  it("Given an open directory and an open file, When described in pt-BR, Then it warns for each with the mode", () => {
    const dir = join(root, "secrets");
    mkdirSync(dir);
    chmodSync(dir, 0o755);
    writeFileSync(join(dir, "db.key"), "x", { mode: 0o644 });
    chmodSync(join(dir, "db.key"), 0o644);
    setLocale("pt-BR");

    const report = describeSecretStorage(opts("wsl"));

    expect(report.status).toBe(SecretCheckStatus.Warn);
    const text = report.checks.map((c) => c.message).join("\n");
    expect(text).toContain("0755");
    expect(text).toContain("db.key");
    expect(text).toContain("0644");
  });

  it("Given a directory on a Windows drive, When described, Then it warns about permissions", () => {
    const report = describeSecretStorage({ kind: "wsl", secretsDir: "/mnt/c/Users/alice/.wa-agent/secrets" });
    expect(report.status).toBe(SecretCheckStatus.Warn);
    expect(report.checks.map((c) => c.message).join(" ")).toContain("/mnt/c");
  });
});
