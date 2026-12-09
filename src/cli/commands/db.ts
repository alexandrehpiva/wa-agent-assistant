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
  if (state === FileVaultState.On) return { name: "FileVault", status: "ok", detail: "on" };
  if (accepted && accepted.state === state) {
    return {
      name: "FileVault",
      status: "ok",
      detail: `off, accepted by you on ${accepted.decidedOn}`,
    };
  }
  return {
    name: "FileVault",
    status: "warn",
    detail: state === FileVaultState.Off ? "off: the whole disk is readable offline" : "unknown",
    fix: "Turn it on in System Settings > Privacy & Security > FileVault and keep its recovery key safe. If you decided to keep it off, record it with `wa doctor accept filevault` (undo with `wa doctor revoke filevault`).",
  };
}

export function dbDoctorChecks(status: DbStatus, acceptedFileVault?: AcceptedFileVault): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  checks.push({
    name: "Database driver",
    status: status.driver === DbDriverName.Cipher ? "ok" : "warn",
    detail:
      status.driver === DbDriverName.Cipher
        ? "SQLite3 Multiple Ciphers (SQLCipher 4 format)"
        : "node:sqlite (WA_DB_DRIVER=node): encrypted databases cannot be opened",
    ...(status.driver === DbDriverName.Cipher
      ? {}
      : { fix: "Unset WA_DB_DRIVER to use the driver with encryption." }),
  });
  if (status.key.error) {
    checks.push({
      name: "Database key",
      status: "fail",
      detail: status.key.error,
      fix: "Unlock the login Keychain (log in to the Mac) and run `wa db status` again.",
    });
  } else if (status.key.present) {
    checks.push({
      name: "Database key",
      status: "ok",
      detail: `in the macOS Keychain (fingerprint ${status.key.fingerprint})`,
    });
  } else {
    checks.push({
      name: "Database key",
      status: "warn",
      detail: "no key in the macOS Keychain: databases stay in plain text",
      fix: "See docs/SECURITY-MODEL.md (encryption at rest): `wa db key init`, then `wa db key recovery`.",
    });
  }
  for (const db of status.databases) {
    const name = `Database ${db.name}`;
    if (db.open === DbOpenState.Missing) {
      if (db.name !== "auth") checks.push({ name, status: "ok", detail: "not created yet" });
    } else if (db.open === DbOpenState.Encrypted)
      checks.push({ name, status: "ok", detail: "encrypted (SQLCipher 4), opens with the Keychain key" });
    else if (db.open === DbOpenState.Plaintext)
      checks.push({
        name,
        status: "warn",
        detail: "plain text on disk",
        fix: "Encrypt it with the daemon stopped: `wa db encrypt --dry-run`, then `wa db encrypt`.",
      });
    else
      checks.push({
        name,
        status: "fail",
        detail: db.detail ?? db.open,
        fix:
          db.open === DbOpenState.WrongKey
            ? "The Keychain key does not open this file: restore the right key with `wa db key restore`."
            : "Run `wa db status` and see docs/SECURITY-MODEL.md (encryption at rest).",
      });
  }
  if (status.key.present) {
    checks.push(
      status.recovery.matchesKey
        ? {
            name: "Recovery key",
            status: "ok",
            detail: `saved by the owner on ${status.recovery.confirmedAt}`,
          }
        : {
            name: "Recovery key",
            status: "warn",
            detail: "not confirmed as saved for the current key",
            fix: "Run `wa db key recovery` in your own terminal and store the key in your password manager.",
          },
    );
  }
  const session = status.session;
  checks.push(
    session.storage === SessionStorage.EncryptedDb
      ? { name: "WhatsApp session storage", status: "ok", detail: "encrypted database (auth.sqlite)" }
      : session.storage === SessionStorage.Both
        ? {
            name: "WhatsApp session storage",
            status: "warn",
            detail: `auth.sqlite is used, but auth/ still has ${session.folderFiles} plain file(s)`,
            fix: "Move auth/ away after checking the session works.",
          }
        : session.storage === SessionStorage.Folder
          ? {
              name: "WhatsApp session storage",
              status: "warn",
              detail: `plain-text folder auth/ (${session.folderFiles} files)`,
              fix: "With the daemon stopped: `wa db auth encrypt --dry-run`, then `wa db auth encrypt`.",
            }
          : { name: "WhatsApp session storage", status: "ok", detail: "no session yet" },
  );
  checks.push(fileVaultCheck(status.fileVault, acceptedFileVault));
  checks.push(
    status.plaintextCopies.count === 0
      ? { name: "Plain-text backups", status: "ok", detail: "none in backups/" }
      : {
          name: "Plain-text backups",
          status: "warn",
          detail: `${status.plaintextCopies.count} SQLite file(s), ${mib(status.plaintextCopies.bytes)} in backups/`,
          fix: "List them with `wa db status`; deleting them is up to you.",
        },
  );
  return checks;
}

function requireTty(ctx: CliContext, what: string): void {
  if (!ctx.deps.io.interactive) {
    throw new UsageError(
      `${what} needs an interactive terminal.`,
      "Run it yourself in a terminal window: the key must never be printed where an agent or a log can read it.",
    );
  }
}

function renderReport(report: ConversionReport): string {
  const lines = report.targets.map(
    (t) =>
      `${t.name}: ${t.outcome} (${t.before} -> ${t.after}; ${t.tables} tables, ${t.rows} rows, ${t.durationMs} ms)${
        t.error ? ` error: ${t.error}` : ""
      }`,
  );
  if (report.backupDir) lines.push(`Verified backup (kept until you delete it): ${report.backupDir}`);
  if (report.dryRun)
    lines.push("Dry run: nothing in place was changed and the temporary copies were deleted.");
  return lines.join("\n");
}

export function createDbRegistrar(deps: DbCliDeps): (program: Command, ctx: CliContext) => void {
  return (program, ctx) => {
    const db = program
      .command("db")
      .description("Encryption at rest of the local databases (SQLCipher 4, key in the macOS Keychain)");

    ctx.action(
      db
        .command("status")
        .description(
          "Show the driver, the key (presence only), each database, the recovery key and FileVault",
        ),
      async (call) => {
        const status = await collectDbStatus(deps);
        await ctx.emit(call, status, () => {
          const pairs: [string, string | number | boolean | null][] = [
            ["Driver", status.driver],
            [
              "Key",
              status.key.error
                ? `error: ${status.key.error}`
                : status.key.present
                  ? `present (fingerprint ${status.key.fingerprint})`
                  : "absent",
            ],
            ...status.databases.map((d): [string, string] => [
              `Database ${d.name}`,
              `${d.open}${d.detail ? ` (${d.detail})` : ""}`,
            ]),
            [
              "Recovery key",
              status.recovery.matchesKey ? `confirmed ${status.recovery.confirmedAt}` : "not confirmed",
            ],
            [
              "WhatsApp session",
              status.session.storage === SessionStorage.Folder
                ? `plain folder auth/ (${status.session.folderFiles} files)`
                : status.session.storage,
            ],
            ["FileVault", status.fileVault],
            ["Plain-text backups", `${status.plaintextCopies.count} (${mib(status.plaintextCopies.bytes)})`],
          ];
          const list = status.plaintextCopies.paths.map((p) => `  ${p}`);
          return [renderKeyValues(pairs), ...(list.length > 0 ? ["Plain-text copies:", ...list] : [])].join(
            "\n",
          );
        });
      },
    );

    const key = db.command("key").description("Manage the database key in the macOS Keychain");

    ctx.action(
      key.command("init").description("Create the database key in the macOS Keychain (never printed)"),
      async (call) => {
        if (deps.keychain.exists())
          throw new UsageError(
            "A database key already exists in the Keychain.",
            "Nothing was changed. Use `wa db key recovery` to save it, or `wa db key restore` to replace it.",
          );
        const fresh = generateDbKey();
        try {
          deps.keychain.write(fresh);
          const fingerprint = dbKeyFingerprint(fresh);
          await deps.writeRecord({ recoveryConfirmedAt: null, keyFingerprint: null });
          await ctx.emit(
            call,
            { created: true, fingerprint },
            () =>
              `Database key created in the macOS Keychain (fingerprint ${fingerprint}).\nNext: run \`wa db key recovery\` in your own terminal and store the recovery key in your password manager.`,
          );
        } finally {
          fresh.fill(0);
        }
      },
    );

    ctx.action(
      key
        .command("recovery")
        .description("Show the recovery key once (interactive terminal only) and confirm you saved it"),
      async () => {
        requireTty(ctx, "wa db key recovery");
        const master = deps.keychain.read();
        if (!master) throw new UsageError("There is no database key yet.", "Run `wa db key init` first.");
        try {
          const recovery = formatRecoveryKey(master);
          const lastGroup = recovery.split("-").at(-1) ?? "";
          ctx.print(
            'Recovery key of the local databases. Store it in your password manager (for example a Bitwarden\nsecure note named "wa-agent-assistant database recovery"). Anyone with it and a copy of the files can read them.\n',
          );
          ctx.print(`  ${recovery}\n`);
          ctx.print("Clear the terminal scrollback after saving it.");
          const typed = (
            await deps.promptLine("Type the LAST group of 4 characters to confirm you saved it: ")
          )
            .trim()
            .toUpperCase();
          if (typed !== lastGroup)
            throw new CommandFailure(
              "That does not match: the recovery key is NOT marked as saved.",
              "Run it again.",
            );
          await deps.writeRecord({
            recoveryConfirmedAt: new Date(ctx.now()).toISOString(),
            keyFingerprint: dbKeyFingerprint(master),
          });
          ctx.print("Recovery key marked as saved.");
        } finally {
          master.fill(0);
        }
      },
    );

    ctx.action(
      key
        .command("restore")
        .description("Put the database key back in the Keychain from the recovery key (hidden input)")
        .option("--force", "replace a different key that is already in the Keychain"),
      async (call) => {
        requireTty(ctx, "wa db key restore");
        const typed = await deps.promptHidden("Recovery key (input hidden): ");
        const restored = typed ? parseRecoveryKey(typed) : null;
        if (!restored)
          throw new UsageError("That is not a valid recovery key.", "Check it in your password manager.");
        try {
          const current = deps.keychain.read();
          const fingerprint = dbKeyFingerprint(restored);
          if (current) {
            const same = dbKeyFingerprint(current) === fingerprint;
            current.fill(0);
            if (same) {
              ctx.print(
                `The Keychain already holds this key (fingerprint ${fingerprint}). Nothing was changed.`,
              );
              return;
            }
            if (!call.opts.force)
              throw new UsageError(
                "A different database key is in the Keychain.",
                "Re-run with --force only if you are sure the databases were encrypted with the recovery key.",
              );
          }
          deps.keychain.write(restored);
          await deps.writeRecord({
            recoveryConfirmedAt: new Date(ctx.now()).toISOString(),
            keyFingerprint: fingerprint,
          });
          ctx.print(`Database key restored to the Keychain (fingerprint ${fingerprint}).`);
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
            encrypt
              ? "Encrypt the databases from a verified backup (the daemon must be stopped)"
              : "Turn encrypted databases back into plain text (rollback; the daemon must be stopped)",
          )
          .option("--dry-run", "do everything on temporary copies and change nothing in place")
          .option("--only <name>", "only one database: messages or agent")
          .option(
            "--skip-recovery-check",
            "encrypt even if the recovery key was not confirmed as saved (not recommended)",
          )
          .addHelpText(
            "after",
            `
Steps per database: checkpoint, integrity check and row counts; verified backup in backups/pre-${direction}-<date>/;
a converted copy made from that backup and checked again; atomic swap; check through the real open path,
with automatic restore of the backup if it fails. The daemon must be stopped (\`wa daemon stop\`).

Examples:
  $ wa db ${direction} --dry-run
  $ wa db ${direction}`,
          ),
        async (call) => {
          if (resolveDbDriverName(deps.env ?? processEnv()) !== DbDriverName.Cipher)
            throw new UsageError(
              "WA_DB_DRIVER=node cannot encrypt or decrypt.",
              "Unset WA_DB_DRIVER and retry.",
            );
          const only = call.opts.only as string | undefined;
          const all = targets(deps.paths());
          const chosen = only ? all.filter((t) => t.name === only) : all;
          if (chosen.length === 0)
            throw new UsageError(`Unknown database "${only}".`, "Use messages or agent.");
          const master = deps.keychain.read();
          if (!master)
            throw new UsageError("There is no database key in the Keychain.", "Run `wa db key init` first.");
          try {
            if (encrypt && !call.opts.dryRun && !call.opts.skipRecoveryCheck) {
              const record = await deps.readRecord();
              if (record.keyFingerprint !== dbKeyFingerprint(master))
                throw new UsageError(
                  "The recovery key of the current key was not confirmed as saved.",
                  "Run `wa db key recovery` in your own terminal first (or --skip-recovery-check).",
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
        .description(
          "Consistent, verified copy of the databases while the daemon runs (encrypted when a key exists)",
        )
        .option("--dest <dir>", "new or empty folder for the copy (default: <state>/backups/db-<date>)")
        .option("--only <name>", "only one database: messages, agent or auth")
        .option("--require-encrypted", "fail instead of writing a plain-text copy when there is no key")
        .addHelpText(
          "after",
          `
The copy is read inside one read transaction (VACUUM INTO): the daemon keeps running and is not blocked.
Each file is reopened and checked (integrity_check, schema version, tables; exact row counts when the daemon
is stopped) and listed in manifest.json with its SHA-256. Encrypted databases give copies encrypted with the
same key; a plain-text database is encrypted in the copy when the Keychain has a key.
Output: one line per database, then "backup_dir=<path>"; with --json, the full report.

Examples:
  $ wa db backup
  $ wa --json db backup --dest ~/.wa-agent/backups/pre-restart-$(date +%Y%m%d-%H%M%S) --require-encrypted`,
        ),
      async (call) => {
        if (resolveDbDriverName(deps.env ?? processEnv()) !== DbDriverName.Cipher)
          throw new UsageError(
            "WA_DB_DRIVER=node cannot make encrypted backups.",
            "Unset WA_DB_DRIVER and retry.",
          );
        const paths = deps.paths();
        const only = call.opts.only as string | undefined;
        const chosen = backupTargets(paths).filter((t) => !only || t.name === only);
        if (chosen.length === 0)
          throw new UsageError(`Unknown database "${only}".`, "Use messages, agent or auth.");
        const stampText = new Date(ctx.now()).toISOString().replace(/[:.]/g, "-");
        const destDir = (call.opts.dest as string | undefined) ?? join(paths.backupsDir, `db-${stampText}`);
        const master = readKey(deps.keychain);
        if (master.error)
          throw new CommandFailure(`Keychain: ${master.error}`, "Unlock the login Keychain and retry.");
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
              ...report.skipped.map((s) => `${s.name} skipped (${s.reason})`),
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
        .description("Put a `wa db backup` folder back (the daemon must be stopped)")
        .option("--only <name>", "only one database: messages, agent or auth")
        .option("-y, --yes", "do not ask for confirmation")
        .addHelpText(
          "after",
          `
Checks every copy against manifest.json (SHA-256, integrity, row counts) before touching anything, moves the
current files to backups/pre-restore-<date>/, swaps atomically and checks again; on failure the current
files are put back. Messages received after the backup are lost from the local store.

Example:
  $ wa db restore ~/.wa-agent/backups/db-2026-11-23T20-00-00-000Z`,
        ),
      async (call) => {
        const paths = deps.paths();
        const only = call.opts.only as string | undefined;
        const chosen = backupTargets(paths).filter((t) => !only || t.name === only);
        if (chosen.length === 0)
          throw new UsageError(`Unknown database "${only}".`, "Use messages, agent or auth.");
        await ctx.confirmDestructive(call, "Replace the current databases with this backup?");
        const master = readKey(deps.keychain);
        if (master.error) throw new CommandFailure(`Keychain: ${master.error}`);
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

    const auth = db
      .command("auth")
      .description("Move the WhatsApp session (auth/) into the encrypted auth.sqlite, or back");
    for (const verb of ["encrypt", "rollback"] as const) {
      ctx.action(
        auth
          .command(verb)
          .description(
            verb === "encrypt"
              ? "Import auth/ into an encrypted auth.sqlite, checked byte for byte (the daemon must be stopped)"
              : "Write the current session from auth.sqlite back to auth/ (the daemon must be stopped)",
          )
          .option("--dry-run", "do everything on a temporary copy and change nothing in place")
          .addHelpText(
            "after",
            verb === "encrypt"
              ? `
Every file of auth/ goes into auth.sqlite with its exact name and bytes; the copy is reopened and compared
file by file (SHA-256) before anything moves. Then auth/ is renamed to auth.plain-pre-cripto (deleting it is
the owner's decision) and an empty auth/ is left. Start the daemon and check it connects without a new QR.

Examples:
  $ wa db auth encrypt --dry-run
  $ wa db auth encrypt`
              : `
Exports the CURRENT session from auth.sqlite (not the old plain folder, which may be stale) to auth/,
compares it byte for byte, and keeps the encrypted database in backups/auth-sqlite-<date>/.

Example:
  $ wa db auth rollback`,
          ),
        async (call) => {
          if (resolveDbDriverName(deps.env ?? processEnv()) !== DbDriverName.Cipher)
            throw new UsageError(
              "WA_DB_DRIVER=node cannot open auth.sqlite.",
              "Unset WA_DB_DRIVER and retry.",
            );
          const master = deps.keychain.read();
          if (!master)
            throw new UsageError("There is no database key in the Keychain.", "Run `wa db key init` first.");
          try {
            if (verb === "encrypt" && !call.opts.dryRun) {
              const record = await deps.readRecord();
              if (record.keyFingerprint !== dbKeyFingerprint(master))
                throw new UsageError(
                  "The recovery key of the current key was not confirmed as saved.",
                  "Run `wa db key recovery` in your own terminal first.",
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
