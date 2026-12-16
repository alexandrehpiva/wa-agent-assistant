import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createDbRegistrar,
  type DbCliDeps,
  type DbStatus,
  dbDoctorChecks,
  FileVaultState,
} from "../../src/cli/commands/db.js";
import { probeFileVault } from "../../src/cli/commands/db-module.js";
import { createNineRouterRegistrar } from "../../src/cli/commands/ninerouter.js";
import { createTotpRegistrar } from "../../src/cli/commands/totp.js";
import { CliContext } from "../../src/cli/context.js";
import { buildProgram, runProgram } from "../../src/cli/program.js";
import { setLocale } from "../../src/i18n/index.js";
import { base32Decode, counterAt, hotp } from "../../src/secrets/totp.js";
import { MemoryTotpStateStore } from "../../src/secrets/totp-gate.js";
import { createHarness } from "../helpers/cli-harness.js";
import { FakeDbKeyStore } from "../helpers/fake-db-keychain.js";

const FILE_NOTICE = "secrets are kept in files";

beforeEach(() => setLocale("en-US"));
afterEach(() => setLocale("en-US"));

async function drive(
  register: (program: ReturnType<typeof buildProgram>, ctx: CliContext) => void,
  argv: string[],
  interactive = true,
) {
  const h = createHarness({ interactive });
  let out = "";
  let err = "";
  h.deps.io.out = (text: string) => {
    out += text;
  };
  h.deps.io.err = (text: string) => {
    err += text;
  };
  const program = buildProgram(h.deps);
  register(program, new CliContext(h.deps));
  const code = await runProgram(program, h.deps, argv);
  return { code, out, err, h };
}

function totpRegistrar(options: { fileBacked: boolean; failWrite: boolean }) {
  let shown = "";
  const seedWrites: Uint8Array[] = [];
  const keychain = {
    read: () => null,
    write: (seed: Uint8Array) => {
      if (options.failWrite) throw new Error("disk full");
      seedWrites.push(seed);
    },
    exists: () => false,
    remove: () => undefined,
  };
  return {
    capture: (text: string) => {
      shown += text;
    },
    registrar: (now: () => number) =>
      createTotpRegistrar({
        keychain,
        stateStore: () => new MemoryTotpStateStore(),
        storageNotice: options.fileBacked ? () => FILE_NOTICE : undefined,
        prompt: async () => {
          const key =
            /(?:type the key by hand|digite a chave manualmente): ([A-Z2-7]+)/i.exec(shown)?.[1] ?? "";
          const seed = base32Decode(key);
          if (!seed) throw new Error("no seed shown");
          return hotp(seed, counterAt(now()));
        },
      }),
  };
}

async function runTotpSetup(options: { fileBacked: boolean; failWrite: boolean }) {
  const rig = totpRegistrar(options);
  const h = createHarness({ interactive: true });
  let out = "";
  let err = "";
  h.deps.io.out = (text: string) => {
    out += text;
    rig.capture(text);
  };
  h.deps.io.err = (text: string) => {
    err += text;
  };
  const program = buildProgram(h.deps);
  rig.registrar(h.deps.now)(program, new CliContext(h.deps));
  const code = await runProgram(program, h.deps, ["totp", "setup"]);
  return { code, out, err };
}

describe("wa totp setup texts by secret backend", () => {
  it("Given the file backend, When setup succeeds, Then the closing line names the secrets file and not the Keychain", async () => {
    const r = await runTotpSetup({ fileBacked: true, failWrite: false });

    expect(r.code).toBe(0);
    expect(r.out).toContain("The seed lives only in the protected secrets file.");
    expect(r.out).not.toContain("Keychain");
  });

  it("Given the file backend, When the write fails, Then the error names the secrets file and not the Keychain", async () => {
    const r = await runTotpSetup({ fileBacked: true, failWrite: true });

    expect(r.code).not.toBe(0);
    expect(r.err).toContain("Could not store the seed in the secrets file; nothing was enrolled.");
    expect(r.err).not.toContain("Keychain");
  });

  it("Given the Keychain backend, When setup succeeds or fails, Then the texts are the macOS ones", async () => {
    const ok = await runTotpSetup({ fileBacked: false, failWrite: false });
    const failed = await runTotpSetup({ fileBacked: false, failWrite: true });

    expect(ok.out).toContain("The seed lives only in the macOS Keychain.");
    expect(failed.err).toContain("Could not store the seed in the macOS Keychain; nothing was enrolled.");
  });

  it("Given the file backend in pt-BR, When setup succeeds, Then the closing line is in Portuguese without the Keychain", async () => {
    setLocale("pt-BR");

    const r = await runTotpSetup({ fileBacked: true, failWrite: false });

    expect(r.out).toContain("arquivo protegido de segredos");
    expect(r.out).not.toContain("Chaveiro");
  });
});

describe("wa 9router key remove texts by secret backend", () => {
  function nine(fileBacked: boolean) {
    return createNineRouterRegistrar({
      keychain: { read: () => "k", write: () => undefined, exists: () => true, remove: () => undefined },
      storageNotice: fileBacked ? () => FILE_NOTICE : undefined,
    });
  }

  it("Given the file backend, When the key is removed, Then the message names the secrets file", async () => {
    const r = await drive(nine(true), ["9router", "key", "remove"], false);

    expect(r.out).toContain("removed from the secrets file");
    expect(r.out).not.toContain("Keychain");
  });

  it("Given the Keychain backend, When the key is removed, Then the message is the macOS one", async () => {
    const r = await drive(nine(false), ["9router", "key", "remove"], false);

    expect(r.out).toContain("removed from the Keychain");
  });
});

function statusOf(overrides: Partial<DbStatus> = {}): DbStatus {
  return {
    driver: "sqlite3mc" as DbStatus["driver"],
    key: { present: false, fingerprint: null, error: null },
    databases: [],
    recovery: { confirmedAt: null, matchesKey: false },
    fileVault: FileVaultState.NotApplicable,
    plaintextCopies: { count: 0, bytes: 0, paths: [] },
    session: { storage: "none" as DbStatus["session"]["storage"], folderFiles: 0 },
    ...overrides,
  };
}

describe("wa doctor database lines by platform", () => {
  it("Given Linux (no FileVault, file backend) and no key, When the db checks run, Then FileVault is omitted and the key line names the secrets file", () => {
    const checks = dbDoctorChecks(statusOf(), undefined, true);

    expect(checks.some((c) => c.name === "FileVault")).toBe(false);
    const key = checks.find((c) => c.name === "Database key");
    expect(key?.detail).toBe("no key in the secrets file: databases stay in plain text");
    expect(JSON.stringify(checks)).not.toContain("Keychain");
  });

  it("Given Linux and a key, When the db checks run, Then the key line names the secrets file", () => {
    const checks = dbDoctorChecks(
      statusOf({ key: { present: true, fingerprint: "abcd", error: null } }),
      undefined,
      true,
    );

    expect(checks.find((c) => c.name === "Database key")?.detail).toBe(
      "in the secrets file (fingerprint abcd)",
    );
  });

  it("Given macOS, When the db checks run, Then the FileVault line and the Keychain texts are unchanged", () => {
    const checks = dbDoctorChecks(statusOf({ fileVault: FileVaultState.Unknown }));

    expect(checks.find((c) => c.name === "FileVault")?.status).toBe("warn");
    expect(checks.find((c) => c.name === "Database key")?.detail).toBe(
      "no key in the macOS Keychain: databases stay in plain text",
    );
  });

  it("Given a non-macOS platform, When FileVault is probed, Then it is not applicable without running anything", async () => {
    expect(await probeFileVault("linux")).toBe(FileVaultState.NotApplicable);
    expect(await probeFileVault("wsl")).toBe(FileVaultState.NotApplicable);
  });
});

describe("wa db key init text by secret backend", () => {
  async function init(fileBacked: boolean) {
    const deps = {
      keychain: new FakeDbKeyStore(),
      storageNotice: fileBacked ? () => FILE_NOTICE : undefined,
      writeRecord: async () => undefined,
    } as unknown as DbCliDeps;
    return drive(createDbRegistrar(deps), ["db", "key", "init"], false);
  }

  it("Given the file backend, When the key is created, Then the message says secrets file", async () => {
    const r = await init(true);

    expect(r.out).toContain("Database key created in the secrets file");
    expect(r.out).not.toContain("Keychain");
  });

  it("Given the Keychain backend, When the key is created, Then the message is the macOS one", async () => {
    const r = await init(false);

    expect(r.out).toContain("Database key created in the macOS Keychain");
  });
});
