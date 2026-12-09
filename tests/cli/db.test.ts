import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  collectDbStatus,
  createDbRegistrar,
  type DbCliDeps,
  type DbCryptoRecord,
  dbDoctorChecks,
  FileVaultState,
  fileVaultCheck,
} from "../../src/cli/commands/db.js";
import { CliContext } from "../../src/cli/context.js";
import { buildProgram, runProgram } from "../../src/cli/program.js";
import { base32Encode } from "../../src/secrets/totp.js";
import { DbFileState, inspectDbFile } from "../../src/store/db-driver.js";
import { SqliteStore } from "../../src/store/sqlite-store.js";
import { createHarness } from "../helpers/cli-harness.js";
import { FakeDbKeyStore } from "../helpers/fake-db-keychain.js";
import { ANA, msg } from "../store/fixtures.js";

let dir: string;
beforeEach(() => {
  // These tests exercise encryption: they must not depend on the WA_DB_DRIVER of the environment.
  vi.stubEnv("WA_DB_DRIVER", "sqlite3mc");
  dir = mkdtempSync(join(tmpdir(), "wa-cli-db-"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

interface Rig {
  keychain: FakeDbKeyStore;
  record: DbCryptoRecord;
  typed: string[];
  deps: DbCliDeps;
  daemon: { running: boolean };
  run: (...argv: string[]) => Promise<{ code: number; out: string; err: string }>;
}

function rig(options: { interactive?: boolean; fileVault?: FileVaultState } = {}): Rig {
  const keychain = new FakeDbKeyStore();
  const record: DbCryptoRecord = { recoveryConfirmedAt: null, keyFingerprint: null };
  const typed: string[] = [];
  const daemon = { running: false };
  const deps: DbCliDeps = {
    paths: () => ({
      stateDir: dir,
      messagesDb: join(dir, "db.sqlite"),
      agentDb: join(dir, "agent.sqlite"),
      backupsDir: join(dir, "backups"),
      authDb: join(dir, "auth.sqlite"),
      authDir: join(dir, "auth"),
    }),
    keychain,
    guard: () => ({
      assertStopped: async () => {
        if (daemon.running) throw new Error("The daemon is running.");
      },
      hold: async () => ({ stillHeld: async () => true, release: async () => undefined }),
    }),
    fileVault: async () => options.fileVault ?? FileVaultState.Off,
    readRecord: async () => ({ ...record }),
    writeRecord: async (next) => {
      Object.assign(record, next);
    },
    plaintextCopies: () => [],
    promptLine: async () => typed.shift() ?? "",
    promptHidden: async () => typed.shift() ?? null,
    env: {},
    daemonRunning: async () => daemon.running,
    countFiles: (d) => {
      try {
        return readdirSync(d).length;
      } catch {
        return 0;
      }
    },
  };
  const h = createHarness({ interactive: options.interactive ?? false });
  const registrar = createDbRegistrar(deps);
  const run = async (...argv: string[]) => {
    let out = "";
    let err = "";
    const cliDeps = {
      ...h.deps,
      io: {
        ...h.deps.io,
        out: (t: string) => {
          out += t;
        },
        err: (t: string) => {
          err += t;
        },
      },
    };
    const program = buildProgram(cliDeps);
    registrar(program, new CliContext(cliDeps));
    const code = await runProgram(program, cliDeps, argv);
    return { code, out, err };
  };
  return { keychain, record, typed, deps, daemon, run };
}

function seedMessages(): void {
  const store = new SqliteStore(join(dir, "db.sqlite"));
  store.upsertMessages([msg({ id: "M1", chatJid: ANA, text: "conteudo privado", timestamp: 1 })]);
  store.close();
}

describe("FileVault in the doctor", () => {
  const accepted = { state: "off", decidedOn: "2026-12-01" };

  it("Given FileVault off and no recorded decision, When checked, Then it warns with how to record the decision", () => {
    const check = fileVaultCheck(FileVaultState.Off);

    expect(check.status).toBe("warn");
    expect(check.fix).toContain("wa doctor accept filevault");
    expect(check.fix).not.toContain("config.json");
  });

  it("Given FileVault off and the user's decision recorded for off, When checked, Then it is ok and names the decision date", () => {
    const check = fileVaultCheck(FileVaultState.Off, accepted);

    expect(check).toMatchObject({
      status: "ok",
      detail: "off, accepted by you on 2026-12-01",
    });
    expect(check.fix).toBeUndefined();
  });

  it("Given the decision was for off but the state is now unknown, When checked, Then the warning comes back", () => {
    expect(fileVaultCheck(FileVaultState.Unknown, accepted).status).toBe("warn");
  });

  it("Given FileVault on, When checked with or without a decision, Then it is ok and says on", () => {
    expect(fileVaultCheck(FileVaultState.On, accepted)).toMatchObject({ status: "ok", detail: "on" });
    expect(fileVaultCheck(FileVaultState.On)).toMatchObject({ status: "ok", detail: "on" });
  });

  it("Given a recorded decision, When the whole db doctor runs, Then the FileVault line is ok and other warnings stay", async () => {
    seedMessages();
    const status = await collectDbStatus(rig().deps);

    const checks = dbDoctorChecks(status, accepted);

    expect(checks.find((c) => c.name === "FileVault")?.status).toBe("ok");
    expect(checks.find((c) => c.name === "Database messages")?.status).toBe("warn");
  });
});

describe("wa db", () => {
  it("Given no key and a plain database, When status and doctor run, Then they say plain text, no key and FileVault off, without failing", async () => {
    seedMessages();
    const r = rig();
    const status = await collectDbStatus(r.deps);
    expect(status.key.present).toBe(false);
    expect(status.databases.map((d) => [d.name, d.open])).toEqual([
      ["messages", "plaintext"],
      ["agent", "missing"],
      ["auth", "missing"],
    ]);
    const checks = dbDoctorChecks(status);
    expect(checks.find((c) => c.name === "Database messages")?.status).toBe("warn");
    expect(checks.find((c) => c.name === "FileVault")?.status).toBe("warn");
    expect(checks.some((c) => c.status === "fail")).toBe(false);
    const result = await r.run("db", "status");
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/Database messages:\s+plaintext/);
  });

  it("Given key init, When it runs without a terminal, Then the key goes to the Keychain only and the output shows just the fingerprint", async () => {
    const r = rig();
    const result = await r.run("--json", "db", "key", "init");
    expect(result.code).toBe(0);
    const key = r.keychain.read() as Buffer;
    expect(key).toHaveLength(32);
    for (const text of [result.out, result.err]) {
      expect(text).not.toContain(base32Encode(key));
      expect(text).not.toContain(key.toString("hex"));
    }
    expect(JSON.parse(result.out)).toMatchObject({
      created: true,
      fingerprint: expect.stringMatching(/^[0-9a-f]{8}$/),
    });
    const twice = await r.run("db", "key", "init");
    expect(twice.code).toBe(2);
  });

  it("Given no terminal, When recovery or restore is asked, Then they refuse before reading the key", async () => {
    const r = rig({ interactive: false });
    await r.run("db", "key", "init");
    const reads = r.keychain.reads;
    const recovery = await r.run("db", "key", "recovery");
    expect(recovery.code).toBe(2);
    expect(recovery.out).not.toMatch(/WAK1/);
    expect((await r.run("db", "key", "restore")).code).toBe(2);
    expect(r.keychain.reads).toBe(reads);
  });

  it("Given a terminal, When recovery is shown and the last group is typed back, Then it is marked as saved; a wrong group is not", async () => {
    const r = rig({ interactive: true });
    await r.run("db", "key", "init");
    r.typed.push("ZZZZ");
    const wrong = await r.run("db", "key", "recovery");
    expect(wrong.code).toBe(1);
    expect(r.record.recoveryConfirmedAt).toBeNull();
    const shown = /(WAK1(?:-[A-Z2-7]{1,4})+)/.exec((await r.run("db", "key", "recovery")).out);
    // The prompt already consumed an empty value on the 2nd call; type the right group again.
    const recovery = shown?.[1] as string;
    r.typed.push(recovery.split("-").at(-1) as string);
    const ok = await r.run("db", "key", "recovery");
    expect(ok.code).toBe(0);
    expect(r.record.recoveryConfirmedAt).not.toBeNull();
    const status = await collectDbStatus(r.deps);
    expect(status.recovery.matchesKey).toBe(true);
  });

  it("Given a lost Keychain item, When restore receives the recovery key, Then the same key is back and an encrypted database opens again", async () => {
    seedMessages();
    const r = rig({ interactive: true });
    await r.run("db", "key", "init");
    const original = r.keychain.read() as Buffer;
    const { formatRecoveryKey } = await import("../../src/secrets/db-keychain.js");
    const recovery = formatRecoveryKey(original);
    expect((await r.run("db", "encrypt", "--skip-recovery-check")).code).toBe(0);
    r.keychain.remove();
    expect((await collectDbStatus(r.deps)).databases[0]?.open).toBe("locked");
    r.typed.push(recovery);
    expect((await r.run("db", "key", "restore")).code).toBe(0);
    expect(r.keychain.read()?.equals(original)).toBe(true);
    expect((await collectDbStatus(r.deps)).databases[0]?.open).toBe("encrypted");
  });

  it("Given a key whose recovery was not confirmed, When encrypt runs for real, Then it refuses; dry run and --skip-recovery-check go ahead", async () => {
    seedMessages();
    const r = rig();
    await r.run("db", "key", "init");
    const refused = await r.run("db", "encrypt");
    expect(refused.code).toBe(2);
    expect(inspectDbFile(join(dir, "db.sqlite"))).toBe(DbFileState.Plaintext);
    const dry = await r.run("db", "encrypt", "--dry-run");
    expect(dry.code).toBe(0);
    expect(dry.out).toMatch(/messages: would_convert/);
    expect(inspectDbFile(join(dir, "db.sqlite"))).toBe(DbFileState.Plaintext);
    const real = await r.run("db", "encrypt", "--skip-recovery-check");
    expect(real.code).toBe(0);
    expect(real.out).toMatch(/messages: converted/);
    expect(inspectDbFile(join(dir, "db.sqlite"))).toBe(DbFileState.Encrypted);
    const status = await collectDbStatus(r.deps);
    expect(status.databases[0]?.open).toBe("encrypted");
    const doctor = dbDoctorChecks(status);
    expect(doctor.find((c) => c.name === "Database messages")?.status).toBe("ok");
    expect(doctor.find((c) => c.name === "Recovery key")?.status).toBe("warn");
  });

  it("Given the daemon is running, When encrypt runs, Then it fails and nothing changes", async () => {
    seedMessages();
    const r = rig();
    await r.run("db", "key", "init");
    r.daemon.running = true;
    const result = await r.run("db", "encrypt", "--skip-recovery-check");
    expect(result.code).toBe(1);
    expect(inspectDbFile(join(dir, "db.sqlite"))).toBe(DbFileState.Plaintext);
  });

  it("Given WA_DB_DRIVER=node, When encrypt runs, Then it refuses with a usage error", async () => {
    const r = rig();
    r.deps.env = { WA_DB_DRIVER: "node" };
    await r.run("db", "key", "init");
    expect((await r.run("db", "encrypt", "--dry-run")).code).toBe(2);
  });

  it("Given a key and the daemon running, When `wa db backup --dest` runs, Then it prints one line per database plus backup_dir, and --json has the full report without the key", async () => {
    seedMessages();
    const r = rig();
    r.daemon.running = true;
    await r.run("db", "key", "init");
    const key = r.keychain.read() as Buffer;
    const human = await r.run("db", "backup", "--dest", join(dir, "bk1"));
    expect(human.code).toBe(0);
    expect(human.out).toMatch(/^messages ok encrypted=yes rows=\d+ bytes=\d+ sha256=[0-9a-f]{64} path=\S+$/m);
    expect(human.out).toMatch(/^auth skipped \(no database yet\)$/m);
    expect(human.out).toMatch(new RegExp(`^backup_dir=${join(dir, "bk1")}$`, "m"));
    const json = await r.run("--json", "db", "backup", "--dest", join(dir, "bk2"), "--require-encrypted");
    expect(json.code).toBe(0);
    expect(JSON.parse(json.out)).toMatchObject({ allEncrypted: true, daemonRunning: true });
    for (const text of [human.out, human.err, json.out]) expect(text).not.toContain(key.toString("hex"));
  });

  it("Given no key, When `wa db backup --require-encrypted` runs, Then it fails and writes nothing", async () => {
    seedMessages();
    const r = rig();
    const result = await r.run("db", "backup", "--dest", join(dir, "bk3"), "--require-encrypted");
    expect(result.code).toBe(1);
    expect(readdirSync(dir)).not.toContain("bk3");
  });

  it("Given a session folder, When `wa db auth encrypt` runs, Then it needs the recovery confirmation; dry run and then the real run work and status reports the encrypted session", async () => {
    const { writeFakeAuthFolder } = await import("../helpers/fake-auth-folder.js");
    const { dbKeyFingerprint } = await import("../../src/core/db-key.js");
    await writeFakeAuthFolder(join(dir, "auth"));
    const r = rig();
    await r.run("db", "key", "init");
    expect((await collectDbStatus(r.deps)).session.storage).toBe("folder");
    expect((await r.run("db", "auth", "encrypt")).code).toBe(2);
    const dry = await r.run("db", "auth", "encrypt", "--dry-run");
    expect(dry.code).toBe(0);
    expect(dry.out).toMatch(/^auth would_convert files=\d+/m);
    r.record.keyFingerprint = dbKeyFingerprint(r.keychain.read() as Buffer);
    const real = await r.run("db", "auth", "encrypt");
    expect(real.code).toBe(0);
    expect(real.out).toMatch(/plain_folder=.*auth\.plain-pre-cripto/);
    const status = await collectDbStatus(r.deps);
    expect(status.session.storage).toBe("encrypted_db");
    expect(status.databases.find((d) => d.name === "auth")?.open).toBe("encrypted");
    expect((await r.run("db", "auth", "rollback")).code).toBe(0);
    expect((await collectDbStatus(r.deps)).session.storage).toBe("folder");
  });
});
