/**
 * Picks the secret backend by platform. macOS (and any platform not known to have a file-backed branch, as before)
 * keeps the Keychain classes untouched; Linux and WSL2 use files in `<stateDir>/secrets` (see `file-secret-store.ts`).
 * `storageNotice` is the single place that says what the file backend means for the owner: it returns `null` on
 * the Keychain, so nothing printed on macOS changes.
 */
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { DbKeyStore } from "../core/db-key.js";
import { EnvKey, processEnv } from "../core/env.js";
import { isLinuxLike, type PlatformKind, platformKind } from "../core/platform.js";
import { t } from "../i18n/index.js";
import { MacDbKeychain } from "./db-keychain.js";
import { FileDbKeyStore, FileNineRouterKeyStore, FileSeedStore } from "./file-secret-store.js";
import { MacKeychain, type SeedKeychain } from "./keychain.js";
import { MacNineRouterKeychain, type NineRouterKeyStore } from "./ninerouter-keychain.js";

export interface SecretBackendOptions {
  kind: PlatformKind;
  /** `<stateDir>/secrets`; only used by the file backend. */
  secretsDir: string;
}

export const SECRETS_DIR_NAME = "secrets";

export function secretsDirOf(stateDir: string): string {
  return join(stateDir, SECRETS_DIR_NAME);
}

export function usesFileSecrets(kind: PlatformKind): boolean {
  return isLinuxLike(kind);
}

export function createSeedStore(options: SecretBackendOptions): SeedKeychain {
  return usesFileSecrets(options.kind) ? new FileSeedStore(options.secretsDir) : new MacKeychain();
}

export function createDbKeyStore(options: SecretBackendOptions): DbKeyStore {
  return usesFileSecrets(options.kind) ? new FileDbKeyStore(options.secretsDir) : new MacDbKeychain();
}

export function createNineRouterKeyStore(options: SecretBackendOptions): NineRouterKeyStore {
  return usesFileSecrets(options.kind)
    ? new FileNineRouterKeyStore(options.secretsDir)
    : new MacNineRouterKeychain();
}

/** Text to show after a secret is written: `null` on the Keychain, the not-encrypted warning on files. */
export function storageNotice(options: SecretBackendOptions): string | null {
  return usesFileSecrets(options.kind) ? t("fileSecrets.storageNotice", { dir: options.secretsDir }) : null;
}

/** Options for the running process: the real platform and `<stateDir>/secrets`. */
export function secretBackendOptions(
  stateDir: string,
  kind: PlatformKind = platformKind(),
): SecretBackendOptions {
  return { kind, secretsDir: secretsDirOf(stateDir) };
}

/**
 * Defers building a store until its first use. Entry points that build their dependencies at import time use it
 * so that resolving the state directory (which can throw for an over-long path) happens only when a secret is
 * actually touched.
 */
export function lazyStore<T extends object>(make: () => T): T {
  let made: T | null = null;
  return new Proxy({} as T, {
    get: (_target, property) => {
      made ??= make();
      const value = Reflect.get(made, property) as unknown;
      return typeof value === "function" ? value.bind(made) : value;
    },
  });
}

/**
 * State directory when the caller does not have the resolved paths at hand (same rule as `resolveDaemonPaths`:
 * `$WA_AGENT_HOME` or `~/.wa-agent`). Only a fallback for code that is normally given its keychain.
 */
export function defaultStateDir(env: NodeJS.ProcessEnv = processEnv()): string {
  return resolve(env[EnvKey.AgentHome] ?? join(homedir(), ".wa-agent"));
}
