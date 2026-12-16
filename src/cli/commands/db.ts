/**
 * `wa db`: database encryption state, the Keychain key, the recovery key and the migration.
 * - `wa db status`: driver, key (presence and fingerprint only), state of each database, recovery, FileVault
 *   and plain-text copies inside `backups/` (path and size only).
 * - `wa db key init|recovery|restore`: creates the key in the Keychain; shows the recovery key ONCE in an
 *   interactive terminal and asks for confirmation that it was saved; restores the key from the recovery key.
 * - `wa db encrypt|decrypt [--dry-run]`: migration with a verified backup; requires the daemon to be stopped.
 * The key and the recovery key never go to logs, JSON, argv or files; without a TTY the subcommands that show them refuse.
 * Dependencies are injected (`createDbRegistrar`): the real module wires the Keychain, the lock and FileVault.
 */
import { join } from "node:path";
import type { Command } from "commander";
import {
  type DbKeyStore,
  DbPurpose,
  dbKeyFingerprint,
  generateDbKey,
  staticDbKey,
} from "../../core/db-key.js";
import { processEnv } from "../../core/env.js";
import { t } from "../../i18n/index.js";
import { formatRecoveryKey, parseRecoveryKey } from "../../secrets/db-keychain.js";
import { AuthMigrationError, encryptAuthFolder, exportAuthToFolder } from "../../store/auth-migrate.js";
import { BackupError, backupDatabases, restoreDatabases } from "../../store/db-backup.js";
import {
  DbDriverName,
  DbFileState,
  DbKeyMismatchError,
  DbLockedError,
  inspectDbFile,
  openDatabase,
  resolveDbDriverName,
} from "../../store/db-driver.js";
import {
  ConversionDirection,
  ConversionError,
  type ConversionReport,
  type ConversionTarget,
  convertDatabases,
  type DaemonGuard,
} from "../../store/db-encrypt.js";
import { type CliContext, CommandFailure, UsageError } from "../context.js";
import type { DoctorCheck } from "../doctor.js";
import { renderKeyValues } from "../render.js";

export enum FileVaultState {
  On = "on",
  Off = "off",
  Unknown = "unknown",
  /** The platform has no FileVault (Linux, WSL2): the check and the status row are left out. */
  NotApplicable = "not_applicable",
}

export interface DbCryptoRecord {
  /** When the user confirmed saving the recovery key (ISO), and for which key. */
  recoveryConfirmedAt: string | null;
  keyFingerprint: string | null;
}

export interface DbCliPaths {
  stateDir: string;
  messagesDb: string;
  agentDb: string;
  backupsDir: string;
  /** `auth.sqlite` (encrypted session). */
  authDb: string;
  /** `auth/` (session as a plain-text folder). */
  authDir: string;
}

export interface DbCliDeps {
  paths: () => DbCliPaths;
  keychain: DbKeyStore;
  /** Warning to show after the key is written (`null` on the Keychain). */
  storageNotice?: () => string | null;
  guard: () => DaemonGuard;
  fileVault: () => Promise<FileVaultState>;
  readRecord: () => Promise<DbCryptoRecord>;
  writeRecord: (record: DbCryptoRecord) => Promise<void>;
  /** Plain-text copies (path and size) inside `backups/`. */
  plaintextCopies: (backupsDir: string) => { path: string; size: number }[];
  /** Line typed in the clear (TTY only). */
  promptLine: (question: string) => Promise<string>;
  /** Line typed with hidden input (TTY only); `null` when cancelled. */
  promptHidden: (question: string) => Promise<string | null>;
  /** Environment variables (driver choice). */
  env?: NodeJS.ProcessEnv;
  /** Is the daemon up? (Backup: exact counts only with it stopped.) */
  daemonRunning: () => Promise<boolean>;
  /** How many files a folder has (0 if it does not exist). */
  countFiles: (dir: string) => number;
}

export enum DbOpenState {
  Missing = "missing",
  Plaintext = "plaintext",
  Encrypted = "encrypted",
  Locked = "locked",
  WrongKey = "wrong_key",
  Error = "error",
}

export interface DbFileStatus {
  name: string;
  path: string;
  file: DbFileState;
  open: DbOpenState;
  detail?: string;
}

export interface DbStatus {
  driver: DbDriverName;
  key: { present: boolean; fingerprint: string | null; error: string | null };
  databases: DbFileStatus[];
  recovery: { confirmedAt: string | null; matchesKey: boolean };
  fileVault: FileVaultState;
  plaintextCopies: { count: number; bytes: number; paths: string[] };
  session: { storage: SessionStorage; folderFiles: number };
}

function targets(paths: DbCliPaths): ConversionTarget[] {
  return [
    { name: "messages", path: paths.messagesDb, purpose: DbPurpose.Messages },
    { name: "agent", path: paths.agentDb, purpose: DbPurpose.Agent },
  ];
}

/** Databases included in the backup: the two data databases and the encrypted session, when it exists. */
function backupTargets(paths: DbCliPaths): ConversionTarget[] {
  return [...targets(paths), { name: "auth", path: paths.authDb, purpose: DbPurpose.Auth }];
}

export enum SessionStorage {
  None = "none",
  Folder = "folder",
  EncryptedDb = "encrypted_db",
  Both = "both",
}

function sessionStorageOf(paths: DbCliPaths, countFiles: (dir: string) => number) {
  const dbState = inspectDbFile(paths.authDb);
  const hasDb = dbState !== DbFileState.Missing && dbState !== DbFileState.Empty;
  const folderFiles = countFiles(paths.authDir);
  const storage =
    hasDb && folderFiles > 0
      ? SessionStorage.Both
      : hasDb
        ? SessionStorage.EncryptedDb
        : folderFiles > 0
          ? SessionStorage.Folder
          : SessionStorage.None;
  return { storage, folderFiles };
}

/** Does the key live in the file backend (Linux, WSL2)? Only that backend has a storage notice. */
function fileBacked(deps: Pick<DbCliDeps, "storageNotice">): boolean {
  return (deps.storageNotice?.() ?? null) !== null;
}

function warnStorage(ctx: CliContext, deps: DbCliDeps): void {
  const notice = deps.storageNotice?.();
  if (notice) ctx.warn(notice);
}

function readKey(keychain: DbKeyStore): { key: Buffer | null; error: string | null } {
  try {
    return { key: keychain.read(), error: null };
  } catch (error) {
    return { key: null, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Full state, without secrets: the key only shows up as presence and fingerprint. */
export async function collectDbStatus(deps: DbCliDeps): Promise<DbStatus> {
  const paths = deps.paths();
  const driver = resolveDbDriverName(deps.env ?? processEnv());
  const { key, error } = readKey(deps.keychain);
  const fingerprint = key ? dbKeyFingerprint(key) : null;
  const provider = staticDbKey(key);
  const databases: DbFileStatus[] = [];
  for (const target of backupTargets(paths)) {
    const file = inspectDbFile(target.path);
    const entry: DbFileStatus = { name: target.name, path: target.path, file, open: DbOpenState.Missing };
    if (file === DbFileState.Plaintext) entry.open = DbOpenState.Plaintext;
    else if (file === DbFileState.Encrypted) {
      try {
        openDatabase(target.path, {
          purpose: target.purpose,
          readOnly: true,
          keyProvider: provider,
          driver,
        }).close();
        entry.open = DbOpenState.Encrypted;
      } catch (failure) {
        entry.open =
          failure instanceof DbLockedError
            ? DbOpenState.Locked
            : failure instanceof DbKeyMismatchError
              ? DbOpenState.WrongKey
              : DbOpenState.Error;
        entry.detail = failure instanceof Error ? failure.message : String(failure);
      }
    }
    databases.push(entry);
  }
  key?.fill(0);
  const record = await deps.readRecord();
  const copies = deps.plaintextCopies(paths.backupsDir);
  return {
    driver,
    key: { present: fingerprint !== null, fingerprint, error },
    databases,
    recovery: {
      confirmedAt: record.recoveryConfirmedAt,
      matchesKey: fingerprint !== null && record.keyFingerprint === fingerprint,
    },
    fileVault: await deps.fileVault(),
    plaintextCopies: {
      count: copies.length,
      bytes: copies.reduce((sum, c) => sum + c.size, 0),
      paths: copies.map((c) => c.path),
    },
    session: sessionStorageOf(paths, deps.countFiles),
  };
}

function mib(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

/** The user's decision to accept FileVault being off (`assistant.doctor.acceptedWarnings`). */
export interface AcceptedFileVault {
  /** State in which the decision applies; another state brings the warning back. */
  state: string;
  /** `YYYY-MM-DD`. */
  decidedOn: string;
}

/** FileVault. Off and accepted by the user is not pending; if the state changes, the warning comes back. */
export function fileVaultCheck(state: FileVaultState, accepted?: AcceptedFileVault): DoctorCheck {
  if (state === FileVaultState.On)
    return { name: t("cliData.db.labelFileVault"), status: "ok", detail: "on" };
  if (accepted && accepted.state === state) {
    return {
      name: t("cliData.db.labelFileVault"),
      status: "ok",
      detail: t("cliData.db.fileVaultAccepted", { date: accepted.decidedOn }),
    };
  }
  return {
    name: t("cliData.db.labelFileVault"),
    status: "warn",
    detail: state === FileVaultState.Off ? t("cliData.db.fileVaultOff") : t("cliData.db.fileVaultUnknown"),
    fix: t("cliData.db.fileVaultFix"),
  };
}

export function dbDoctorChecks(
  status: DbStatus,
  acceptedFileVault?: AcceptedFileVault,
  /** The key lives in the file backend (Linux, WSL2) and not in the macOS Keychain. */
  fileBackedKey = false,
): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  checks.push({
    name: t("cliData.db.checkDriver"),
    status: status.driver === DbDriverName.Cipher ? "ok" : "warn",
    detail:
      status.driver === DbDriverName.Cipher
        ? t("cliData.db.driverCipherDetail")
        : t("cliData.db.driverNodeDetail"),
    ...(status.driver === DbDriverName.Cipher ? {} : { fix: t("cliData.db.driverFix") }),
  });
  if (status.key.error) {
    checks.push({
      name: t("cliData.db.checkKey"),
      status: "fail",
      detail: status.key.error,
      fix: t(fileBackedKey ? "cliData.db.keyErrorFixFile" : "cliData.db.keyErrorFix"),
    });
  } else if (status.key.present) {
    checks.push({
      name: t("cliData.db.checkKey"),
      status: "ok",
      detail: t(fileBackedKey ? "cliData.db.keyPresentDetailFile" : "cliData.db.keyPresentDetail", {
        fingerprint: String(status.key.fingerprint),
      }),
    });
  } else {
    checks.push({
      name: t("cliData.db.checkKey"),
      status: "warn",
      detail: t(fileBackedKey ? "cliData.db.keyAbsentDetailFile" : "cliData.db.keyAbsentDetail"),
      fix: t("cliData.db.keyAbsentFix"),
    });
  }
  for (const db of status.databases) {
    const name = t("cliData.db.labelDatabase", { name: db.name });
    if (db.open === DbOpenState.Missing) {
      if (db.name !== "auth") checks.push({ name, status: "ok", detail: t("cliData.db.databaseNotCreated") });
    } else if (db.open === DbOpenState.Encrypted)
      checks.push({ name, status: "ok", detail: t("cliData.db.databaseEncrypted") });
    else if (db.open === DbOpenState.Plaintext)
      checks.push({
        name,
        status: "warn",
        detail: t("cliData.db.databasePlaintext"),
        fix: t("cliData.db.databasePlaintextFix"),
      });
    else
      checks.push({
        name,
        status: "fail",
        detail: db.detail ?? db.open,
        fix:
          db.open === DbOpenState.WrongKey
            ? t("cliData.db.databaseWrongKeyFix")
            : t("cliData.db.databaseOtherFix"),
      });
  }
  if (status.key.present) {
    checks.push(
      status.recovery.matchesKey
        ? {
            name: t("cliData.db.labelRecoveryKey"),
            status: "ok",
            detail: t("cliData.db.recoverySaved", { date: String(status.recovery.confirmedAt) }),
          }
        : {
            name: t("cliData.db.labelRecoveryKey"),
            status: "warn",
            detail: t("cliData.db.recoveryNotConfirmedDetail"),
            fix: t("cliData.db.recoveryFix"),
          },
    );
  }
  const session = status.session;
  checks.push(
    session.storage === SessionStorage.EncryptedDb
      ? {
          name: t("cliData.db.checkSessionStorage"),
          status: "ok",
          detail: t("cliData.db.sessionEncrypted"),
        }
      : session.storage === SessionStorage.Both
        ? {
            name: t("cliData.db.checkSessionStorage"),
            status: "warn",
            detail: t("cliData.db.sessionBothDetail", { count: String(session.folderFiles) }),
            fix: t("cliData.db.sessionBothFix"),
          }
        : session.storage === SessionStorage.Folder
          ? {
              name: t("cliData.db.checkSessionStorage"),
              status: "warn",
              detail: t("cliData.db.sessionPlainFolderDetail", { count: String(session.folderFiles) }),
              fix: t("cliData.db.sessionPlainFolderFix"),
            }
          : {
              name: t("cliData.db.checkSessionStorage"),
              status: "ok",
              detail: t("cliData.db.sessionNone"),
            },
  );
  if (status.fileVault !== FileVaultState.NotApplicable)
    checks.push(fileVaultCheck(status.fileVault, acceptedFileVault));
  checks.push(
    status.plaintextCopies.count === 0
      ? { name: t("cliData.db.labelPlaintextBackups"), status: "ok", detail: t("cliData.db.backupsNone") }
      : {
          name: t("cliData.db.labelPlaintextBackups"),
          status: "warn",
          detail: t("cliData.db.backupsDetail", {
            count: String(status.plaintextCopies.count),
            size: mib(status.plaintextCopies.bytes),
          }),
          fix: t("cliData.db.backupsFix"),
        },
  );
  return checks;
}

function requireTty(ctx: CliContext, what: string): void {
  if (!ctx.deps.io.interactive) {
    throw new UsageError(t("cliData.db.requireTty", { what }), t("cliData.db.requireTtyFix"));
  }
}

function renderReport(report: ConversionReport): string {
  const lines = report.targets.map((tg) => {
    const base = t(tg.error ? "cliData.db.reportTargetError" : "cliData.db.reportTarget", {
      name: tg.name,
      outcome: String(tg.outcome),
      before: String(tg.before),
      after: String(tg.after),
      tables: String(tg.tables),
      rows: String(tg.rows),
      durationMs: String(tg.durationMs),
      ...(tg.error ? { error: tg.error } : {}),
    });
    return base;
  });
  if (report.backupDir) lines.push(t("cliData.db.verifiedBackup", { dir: report.backupDir }));
  if (report.dryRun) lines.push(t("cliData.db.dryRunNothingChanged"));
  return lines.join("\n");
}

export function createDbRegistrar(deps: DbCliDeps): (program: Command, ctx: CliContext) => void {
  return (program, ctx) => {
    const db = program.command("db").description(t("cliData.db.description"));

    ctx.action(db.command("status").description(t("cliData.db.statusDescription")), async (call) => {
      const status = await collectDbStatus(deps);
      await ctx.emit(call, status, () => {
        const pairs: [string, string | number | boolean | null][] = [
          [t("cliData.db.labelDriver"), status.driver],
          [
            t("cliData.db.labelKey"),
            status.key.error
              ? t("cliData.db.keyError", { error: status.key.error })
              : status.key.present
                ? t("cliData.db.keyPresent", { fingerprint: String(status.key.fingerprint) })
                : t("cliData.db.keyAbsent"),
          ],
          ...status.databases.map((d): [string, string] => [
            t("cliData.db.labelDatabase", { name: d.name }),
            `${d.open}${d.detail ? ` (${d.detail})` : ""}`,
          ]),
          [
            t("cliData.db.labelRecoveryKey"),
            status.recovery.matchesKey
              ? t("cliData.db.recoveryConfirmed", { date: String(status.recovery.confirmedAt) })
              : t("cliData.db.recoveryNotConfirmed"),
          ],
          [
            t("cliData.db.labelWhatsappSession"),
            status.session.storage === SessionStorage.Folder
              ? t("cliData.db.sessionPlainFolder", { count: String(status.session.folderFiles) })
              : status.session.storage,
          ],
          ...(status.fileVault === FileVaultState.NotApplicable
            ? []
            : [[t("cliData.db.labelFileVault"), status.fileVault] as [string, string]]),
          [
            t("cliData.db.labelPlaintextBackups"),
            `${status.plaintextCopies.count} (${mib(status.plaintextCopies.bytes)})`,
          ],
        ];
        const list = status.plaintextCopies.paths.map((p) => `  ${p}`);
        return [
          renderKeyValues(pairs),
          ...(list.length > 0 ? [t("cliData.db.plaintextCopiesHeading"), ...list] : []),
        ].join("\n");
      });
    });

    const key = db.command("key").description(t("cliData.db.keyDescription"));

    ctx.action(key.command("init").description(t("cliData.db.keyInitDescription")), async (call) => {
      if (deps.keychain.exists())
        throw new UsageError(
          t(fileBacked(deps) ? "cliData.db.keyAlreadyExistsFile" : "cliData.db.keyAlreadyExists"),
          t("cliData.db.keyAlreadyExistsFix"),
        );
      const fresh = generateDbKey();
      try {
        deps.keychain.write(fresh);
        warnStorage(ctx, deps);
        const fingerprint = dbKeyFingerprint(fresh);
        await deps.writeRecord({ recoveryConfirmedAt: null, keyFingerprint: null });
        await ctx.emit(call, { created: true, fingerprint }, () =>
          t(fileBacked(deps) ? "cliData.db.keyCreatedFile" : "cliData.db.keyCreated", { fingerprint }),
        );
      } finally {
        fresh.fill(0);
      }
    });

    ctx.action(key.command("recovery").description(t("cliData.db.keyRecoveryDescription")), async () => {
      requireTty(ctx, "wa db key recovery");
      const master = deps.keychain.read();
      if (!master) throw new UsageError(t("cliData.db.noKeyYet"), t("cliData.db.runKeyInitFirst"));
      try {
        const recovery = formatRecoveryKey(master);
        const lastGroup = recovery.split("-").at(-1) ?? "";
        ctx.print(t("cliData.db.recoveryIntro"));
        ctx.print(`  ${recovery}\n`);
        ctx.print(t("cliData.db.clearScrollback"));
        const typed = (await deps.promptLine(t("cliData.db.confirmLastGroupPrompt"))).trim().toUpperCase();
        if (typed !== lastGroup)
          throw new CommandFailure(t("cliData.db.recoveryMismatch"), t("cliData.db.runItAgain"));
        await deps.writeRecord({
          recoveryConfirmedAt: new Date(ctx.now()).toISOString(),
          keyFingerprint: dbKeyFingerprint(master),
        });
        ctx.print(t("cliData.db.recoveryMarked"));
      } finally {
        master.fill(0);
      }
    });

    ctx.action(
      key
        .command("restore")
        .description(t("cliData.db.keyRestoreDescription"))
        .option("--force", t("cliData.db.forceOption")),
      async (call) => {
        requireTty(ctx, "wa db key restore");
        const typed = await deps.promptHidden(t("cliData.db.restorePrompt"));
        const restored = typed ? parseRecoveryKey(typed) : null;
        if (!restored)
          throw new UsageError(t("cliData.db.invalidRecoveryKey"), t("cliData.db.checkPasswordManager"));
        try {
          const current = deps.keychain.read();
          const fingerprint = dbKeyFingerprint(restored);
          if (current) {
            const same = dbKeyFingerprint(current) === fingerprint;
            current.fill(0);
            if (same) {
              ctx.print(
                t(fileBacked(deps) ? "cliData.db.fileAlreadyHolds" : "cliData.db.keychainAlreadyHolds", {
                  fingerprint,
                }),
              );
              return;
            }
            if (!call.opts.force)
              throw new UsageError(
                t(fileBacked(deps) ? "cliData.db.differentKeyInFile" : "cliData.db.differentKeyInKeychain"),
                t("cliData.db.forceOnlyIfSure"),
              );
          }
          deps.keychain.write(restored);
          warnStorage(ctx, deps);
          await deps.writeRecord({
            recoveryConfirmedAt: new Date(ctx.now()).toISOString(),
            keyFingerprint: fingerprint,
          });
          ctx.print(
            t(fileBacked(deps) ? "cliData.db.keyRestoredFile" : "cliData.db.keyRestored", { fingerprint }),
          );
        } finally {
          restored.fill(0);
        }
      },
    );

    for (const direction of [ConversionDirection.Encrypt, ConversionDirection.Decrypt]) {
      const encrypt = direction === ConversionDirection.Encrypt;
      ctx.action(
        db
          .command(direction)
          .description(
            encrypt ? t("cliData.db.convertEncryptDescription") : t("cliData.db.convertDecryptDescription"),
          )
          .option("--dry-run", t("cliData.db.dryRunOption"))
          .option("--only <name>", t("cliData.db.onlyMessagesOrAgentOption"))
          .option("--skip-recovery-check", t("cliData.db.skipRecoveryOption"))
          .addHelpText("after", t("cliData.db.convertHelp", { direction })),
        async (call) => {
          if (resolveDbDriverName(deps.env ?? processEnv()) !== DbDriverName.Cipher)
            throw new UsageError(t("cliData.db.driverNodeCannotConvert"), t("cliData.db.unsetDriverRetry"));
          const only = call.opts.only as string | undefined;
          const all = targets(deps.paths());
          const chosen = only ? all.filter((tg) => tg.name === only) : all;
          if (chosen.length === 0)
            throw new UsageError(
              t("cliData.db.unknownDatabase", { name: only ?? "" }),
              t("cliData.db.useMessagesOrAgent"),
            );
          const master = deps.keychain.read();
          if (!master)
            throw new UsageError(
              t(fileBacked(deps) ? "cliData.db.noDatabaseKeyInFile" : "cliData.db.noDatabaseKeyInKeychain"),
              t("cliData.db.runKeyInitFirst"),
            );
          try {
            if (encrypt && !call.opts.dryRun && !call.opts.skipRecoveryCheck) {
              const record = await deps.readRecord();
              if (record.keyFingerprint !== dbKeyFingerprint(master))
                throw new UsageError(
                  t("cliData.db.recoveryNotConfirmedForKey"),
                  t("cliData.db.recoveryFixSkipCheck"),
                );
            }
            const report = await convertDatabases({
              direction,
              stateDir: deps.paths().stateDir,
              targets: chosen,
              keyProvider: staticDbKey(master),
              guard: deps.guard(),
              dryRun: Boolean(call.opts.dryRun),
              now: () => new Date(ctx.now()),
              progress: (line) => ctx.warn(line),
            });
            await ctx.emit(call, report, () => renderReport(report));
          } catch (error) {
            if (error instanceof ConversionError)
              throw new CommandFailure(`${error.message}\n${renderReport(error.report)}`);
            throw error;
          } finally {
            master.fill(0);
          }
        },
      );
    }

    ctx.action(
      db
        .command("backup")
        .description(t("cliData.db.backupDescription"))
        .option("--dest <dir>", t("cliData.db.destOption"))
        .option("--only <name>", t("cliData.db.onlyMessagesAgentOrAuthOption"))
        .option("--require-encrypted", t("cliData.db.requireEncryptedOption"))
        .addHelpText("after", t("cliData.db.backupHelp")),
      async (call) => {
        if (resolveDbDriverName(deps.env ?? processEnv()) !== DbDriverName.Cipher)
          throw new UsageError(t("cliData.db.driverNodeCannotBackup"), t("cliData.db.unsetDriverRetry"));
        const paths = deps.paths();
        const only = call.opts.only as string | undefined;
        const chosen = backupTargets(paths).filter((tg) => !only || tg.name === only);
        if (chosen.length === 0)
          throw new UsageError(
            t("cliData.db.unknownDatabase", { name: only ?? "" }),
            t("cliData.db.useMessagesAgentOrAuth"),
          );
        const stampText = new Date(ctx.now()).toISOString().replace(/[:.]/g, "-");
        const destDir = (call.opts.dest as string | undefined) ?? join(paths.backupsDir, `db-${stampText}`);
        const master = readKey(deps.keychain);
        if (master.error)
          throw new CommandFailure(
            t(fileBacked(deps) ? "cliData.db.storageError" : "cliData.db.keychainError", {
              error: master.error,
            }),
            t(fileBacked(deps) ? "cliData.db.checkSecretsDirRetry" : "cliData.db.unlockKeychainRetry"),
          );
        try {
          const report = backupDatabases({
            targets: chosen,
            destDir,
            keyProvider: staticDbKey(master.key),
            daemonRunning: await deps.daemonRunning(),
            requireEncrypted: Boolean(call.opts.requireEncrypted),
            now: () => new Date(ctx.now()),
            progress: (line) => ctx.warn(line),
          });
          await ctx.emit(call, report, () =>
            [
              ...report.files.map(
                (f) =>
                  `${f.name} ok encrypted=${f.encrypted ? "yes" : "no"} rows=${f.rows} bytes=${f.bytes} sha256=${f.sha256} path=${f.path}`,
              ),
              ...report.skipped.map((s) => t("cliData.db.backupSkipped", { name: s.name, reason: s.reason })),
              `backup_dir=${report.dir}`,
            ].join("\n"),
          );
        } catch (error) {
          if (error instanceof BackupError) throw new CommandFailure(error.message);
          throw error;
        } finally {
          master.key?.fill(0);
        }
      },
    );

    ctx.action(
      db
        .command("restore <dir>")
        .description(t("cliData.db.restoreDescription"))
        .option("--only <name>", t("cliData.db.onlyMessagesAgentOrAuthOption"))
        .option("-y, --yes", t("cliData.db.yesOption"))
        .addHelpText("after", t("cliData.db.restoreHelp")),
      async (call) => {
        const paths = deps.paths();
        const only = call.opts.only as string | undefined;
        const chosen = backupTargets(paths).filter((tg) => !only || tg.name === only);
        if (chosen.length === 0)
          throw new UsageError(
            t("cliData.db.unknownDatabase", { name: only ?? "" }),
            t("cliData.db.useMessagesAgentOrAuth"),
          );
        await ctx.confirmDestructive(call, t("cliData.db.replaceConfirm"));
        const master = readKey(deps.keychain);
        if (master.error)
          throw new CommandFailure(
            t(fileBacked(deps) ? "cliData.db.storageError" : "cliData.db.keychainError", {
              error: master.error,
            }),
          );
        try {
          const report = await restoreDatabases({
            fromDir: call.args[0] as string,
            stateDir: paths.stateDir,
            targets: chosen,
            keyProvider: staticDbKey(master.key),
            guard: deps.guard(),
            now: () => new Date(ctx.now()),
            progress: (line) => ctx.warn(line),
          });
          await ctx.emit(call, report, () =>
            [
              ...report.restored.map(
                (r) => `${r.name} restored rows=${r.rows} encrypted=${r.encrypted ? "yes" : "no"}`,
              ),
              `previous_files=${report.savedCurrentTo}`,
            ].join("\n"),
          );
        } catch (error) {
          if (error instanceof BackupError) throw new CommandFailure(error.message);
          throw error;
        } finally {
          master.key?.fill(0);
        }
      },
    );

    const auth = db.command("auth").description(t("cliData.db.authDescription"));
    for (const verb of ["encrypt", "rollback"] as const) {
      ctx.action(
        auth
          .command(verb)
          .description(
            verb === "encrypt"
              ? t("cliData.db.authEncryptDescription")
              : t("cliData.db.authRollbackDescription"),
          )
          .option("--dry-run", t("cliData.db.authDryRunOption"))
          .addHelpText(
            "after",
            verb === "encrypt" ? t("cliData.db.authEncryptHelp") : t("cliData.db.authRollbackHelp"),
          ),
        async (call) => {
          if (resolveDbDriverName(deps.env ?? processEnv()) !== DbDriverName.Cipher)
            throw new UsageError(t("cliData.db.driverNodeCannotOpenAuth"), t("cliData.db.unsetDriverRetry"));
          const master = deps.keychain.read();
          if (!master)
            throw new UsageError(
              t(fileBacked(deps) ? "cliData.db.noDatabaseKeyInFile" : "cliData.db.noDatabaseKeyInKeychain"),
              t("cliData.db.runKeyInitFirst"),
            );
          try {
            if (verb === "encrypt" && !call.opts.dryRun) {
              const record = await deps.readRecord();
              if (record.keyFingerprint !== dbKeyFingerprint(master))
                throw new UsageError(
                  t("cliData.db.recoveryNotConfirmedForKey"),
                  t("cliData.db.recoveryFixPlain"),
                );
            }
            const options = {
              stateDir: deps.paths().stateDir,
              keyProvider: staticDbKey(master),
              guard: deps.guard(),
              dryRun: Boolean(call.opts.dryRun),
              now: () => new Date(ctx.now()),
              progress: (line: string) => ctx.warn(line),
            };
            const report =
              verb === "encrypt" ? await encryptAuthFolder(options) : await exportAuthToFolder(options);
            await ctx.emit(call, report, () =>
              [
                `auth ${report.outcome} files=${report.files} bytes=${report.bytes} digest=${report.digest}`,
                `auth_db=${report.authDb}`,
                ...(report.plainBackup ? [`plain_folder=${report.plainBackup}`] : []),
              ].join("\n"),
            );
          } catch (error) {
            if (error instanceof AuthMigrationError) throw new CommandFailure(error.message);
            throw error;
          } finally {
            master.fill(0);
          }
        },
      );
    }
  };
}
