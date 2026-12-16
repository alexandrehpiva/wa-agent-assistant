/**
 * Pure description of where secrets live and whether the permission bits are right, for `wa doctor`.
 * It reads only metadata (never a file's content) and takes the platform and the directory as input.
 */
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { isWindowsMountPath } from "../core/platform.js";
import { t } from "../i18n/index.js";
import { DB_KEY_FILE_NAME, NINEROUTER_KEY_FILE_NAME, SEED_FILE_NAME } from "./file-secret-store.js";
import { type SecretBackendOptions, usesFileSecrets } from "./secret-backends.js";

export enum SecretStorageBackend {
  Keychain = "keychain",
  File = "file",
}

export enum SecretCheckStatus {
  Ok = "ok",
  Warn = "warn",
}

export interface SecretStorageCheck {
  status: SecretCheckStatus;
  message: string;
}

export interface SecretStorageReport {
  backend: SecretStorageBackend;
  /** The worst status among the checks. */
  status: SecretCheckStatus;
  checks: SecretStorageCheck[];
}

const SECRET_FILE_NAMES = [SEED_FILE_NAME, DB_KEY_FILE_NAME, NINEROUTER_KEY_FILE_NAME];
const GROUP_OTHER_BITS = 0o077;

function modeText(mode: number): string {
  return (mode & 0o777).toString(8).padStart(4, "0");
}

export function describeSecretStorage(options: SecretBackendOptions): SecretStorageReport {
  if (!usesFileSecrets(options.kind)) {
    return {
      backend: SecretStorageBackend.Keychain,
      status: SecretCheckStatus.Ok,
      checks: [{ status: SecretCheckStatus.Ok, message: t("fileSecrets.storage.keychain") }],
    };
  }
  const checks: SecretStorageCheck[] = [
    { status: SecretCheckStatus.Ok, message: t("fileSecrets.storage.file", { dir: options.secretsDir }) },
  ];
  if (isWindowsMountPath(options.secretsDir)) {
    checks.push({ status: SecretCheckStatus.Warn, message: t("fileSecrets.storage.windowsMount") });
  }
  let dirMode: number | null = null;
  try {
    dirMode = statSync(options.secretsDir).mode;
  } catch {
    checks.push({ status: SecretCheckStatus.Ok, message: t("fileSecrets.storage.dirMissing") });
  }
  if (dirMode !== null) {
    checks.push(
      (dirMode & GROUP_OTHER_BITS) !== 0
        ? {
            status: SecretCheckStatus.Warn,
            message: t("fileSecrets.storage.dirOpen", { dir: options.secretsDir, mode: modeText(dirMode) }),
          }
        : { status: SecretCheckStatus.Ok, message: t("fileSecrets.storage.dirOk") },
    );
    const present = new Set(readdirSafe(options.secretsDir));
    const openFiles = SECRET_FILE_NAMES.filter((name) => present.has(name)).flatMap((name) => {
      const mode = statSync(join(options.secretsDir, name)).mode;
      return (mode & GROUP_OTHER_BITS) !== 0 ? [{ name, mode }] : [];
    });
    if (openFiles.length === 0) {
      checks.push({ status: SecretCheckStatus.Ok, message: t("fileSecrets.storage.filesOk") });
    }
    for (const file of openFiles) {
      checks.push({
        status: SecretCheckStatus.Warn,
        message: t("fileSecrets.storage.fileOpen", { name: file.name, mode: modeText(file.mode) }),
      });
    }
  }
  const status = checks.some((c) => c.status === SecretCheckStatus.Warn)
    ? SecretCheckStatus.Warn
    : SecretCheckStatus.Ok;
  return { backend: SecretStorageBackend.File, status, checks };
}

function readdirSafe(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}
