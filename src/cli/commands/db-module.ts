/**
 * Descriptor of `wa db` with the real dependencies: macOS Keychain, the daemon lock, `fdesetup` and the
 * `db-crypto.json` record (only dates and a fingerprint, never the key). It also builds the `wa doctor` lines.
 */
import { execFile } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { promisify } from "node:util";
import { isDaemonRunning } from "../../client/daemon-client.js";
import type { AssistantModuleDescriptor } from "../../core/agent-ports.js";
import { type PlatformKind, platformKind } from "../../core/platform.js";
import { acquireDaemonLock } from "../../daemon/lock.js";
import { resolveDaemonPaths } from "../../daemon/paths.js";
import { t } from "../../i18n/index.js";
import {
  createDbKeyStore,
  lazyStore,
  secretBackendOptions,
  storageNotice,
} from "../../secrets/secret-backends.js";
import { type DaemonGuard, findPlaintextCopies } from "../../store/db-encrypt.js";
import type { DoctorCheck } from "../doctor.js";
import { extractHome, readHidden } from "../terminal-input.js";
import {
  type AcceptedFileVault,
  collectDbStatus,
  createDbRegistrar,
  type DbCliDeps,
  type DbCryptoRecord,
  dbDoctorChecks,
  FileVaultState,
} from "./db.js";

export const DB_CRYPTO_RECORD_FILE = "db-crypto.json";
/** The lock pid file is "touched" at this interval so the daemon never finds it stale during the migration. */
const LOCK_TOUCH_MS = 5_000;

async function promptLine(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

export async function probeFileVault(kind: PlatformKind = platformKind()): Promise<FileVaultState> {
  if (kind !== "macos") return FileVaultState.NotApplicable;
  try {
    const { stdout } = await promisify(execFile)("fdesetup", ["status"], { timeout: 5_000 });
    if (/FileVault is On/i.test(stdout)) return FileVaultState.On;
    if (/FileVault is Off/i.test(stdout)) return FileVaultState.Off;
    return FileVaultState.Unknown;
  } catch {
    return FileVaultState.Unknown;
  }
}

function realGuard(home: string | undefined): DaemonGuard {
  const paths = resolveDaemonPaths({ homeDir: home });
  return {
    assertStopped: async () => {
      if (await isDaemonRunning(home))
        throw new Error(
          "The daemon is running. Stop it first (`wa daemon stop`; under launchd, `launchctl bootout gui/$(id -u)/com.wa-agent-assistant.daemon`).",
        );
    },
    hold: async () => {
      const lock = await acquireDaemonLock(paths);
      const timer = setInterval(() => {
        const at = new Date();
        utimes(paths.pidPath, at, at).catch(() => undefined);
      }, LOCK_TOUCH_MS);
      timer.unref();
      return {
        stillHeld: async () => {
          try {
            return Number.parseInt((await readFile(paths.pidPath, "utf8")).trim(), 10) === process.pid;
          } catch {
            return false;
          }
        },
        release: async () => {
          clearInterval(timer);
          await lock.release();
        },
      };
    },
  };
}

function listDir(dir: string): { path: string; size: number; isDir: boolean }[] {
  try {
    return readdirSync(dir).map((name) => {
      const path = join(dir, name);
      const info = statSync(path);
      return { path, size: info.size, isDir: info.isDirectory() };
    });
  } catch {
    return [];
  }
}

export function createRealDbDeps(home: string | undefined): DbCliDeps {
  const paths = () => {
    const daemon = resolveDaemonPaths({ homeDir: home });
    return {
      stateDir: daemon.stateDir,
      messagesDb: daemon.dbPath,
      agentDb: join(daemon.stateDir, "agent.sqlite"),
      backupsDir: join(daemon.stateDir, "backups"),
      authDb: join(daemon.stateDir, "auth.sqlite"),
      authDir: daemon.authDir,
    };
  };
  const secretOptions = () => secretBackendOptions(resolveDaemonPaths({ homeDir: home }).stateDir);
  const recordPath = () => join(paths().stateDir, DB_CRYPTO_RECORD_FILE);
  return {
    paths,
    keychain: lazyStore(() => createDbKeyStore(secretOptions())),
    storageNotice: () => storageNotice(secretOptions()),
    guard: () => realGuard(home),
    fileVault: () => probeFileVault(),
    readRecord: async (): Promise<DbCryptoRecord> => {
      try {
        const parsed = JSON.parse(await readFile(recordPath(), "utf8")) as Partial<DbCryptoRecord>;
        return {
          recoveryConfirmedAt:
            typeof parsed.recoveryConfirmedAt === "string" ? parsed.recoveryConfirmedAt : null,
          keyFingerprint: typeof parsed.keyFingerprint === "string" ? parsed.keyFingerprint : null,
        };
      } catch {
        return { recoveryConfirmedAt: null, keyFingerprint: null };
      }
    },
    writeRecord: async (record) => {
      const target = recordPath();
      const temp = `${target}.${process.pid}.tmp`;
      await writeFile(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
      try {
        await rename(temp, target);
      } finally {
        await rm(temp, { force: true });
      }
    },
    plaintextCopies: (dir) => findPlaintextCopies(dir, listDir),
    promptLine,
    promptHidden: readHidden,
    daemonRunning: () => isDaemonRunning(home).catch(() => false),
    countFiles: (dir) => {
      try {
        return readdirSync(dir).length;
      } catch {
        return 0;
      }
    },
  };
}

/** `wa doctor` lines about encryption (never throws: a problem becomes a line). */
export async function realDbDoctorChecks(
  home: string | undefined,
  acceptedFileVault?: AcceptedFileVault,
): Promise<DoctorCheck[]> {
  try {
    const deps = createRealDbDeps(home);
    const fileBackedKey = (deps.storageNotice?.() ?? null) !== null;
    return dbDoctorChecks(await collectDbStatus(deps), acceptedFileVault, fileBackedKey);
  } catch (error) {
    return [
      {
        name: t("cliData.dbModule.databaseEncryptionName"),
        status: "warn",
        detail: t("cliData.dbModule.couldNotCheck", {
          error: error instanceof Error ? error.message : String(error),
        }),
      },
    ];
  }
}

export const dbModule: AssistantModuleDescriptor = {
  name: "db",
  rpcRoutes: {},
  mcpTools: [],
  cliCommands: [createDbRegistrar(createRealDbDeps(extractHome(process.argv)))],
};
