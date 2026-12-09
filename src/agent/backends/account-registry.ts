/**
 * Read-only access to the Claude account registry (`accounts.json` and `reservations.json`) and to the identity of each
 * account folder. The assistant never writes to these files and never reads credentials.
 *
 * - `AccountRegistryReader`: port exposing the registry and the reservations. A missing, unreadable or invalid file
 *   yields `null` (queue behavior stays exactly as if there were no registry); the log warning never carries an account
 *   path, e-mail, identifier or file excerpt.
 * - `AccountIdentityProbe`: port that returns the `accountHash` (6 hex chars of the SHA-256 of
 *   `oauthAccount.accountUuid`) of an account folder. The on-disk implementation reads only that key from
 *   `<folder>/.claude.json` (the `~/.claude` account uses `<home>/.claude.json`) and keeps only the hash.
 * - Both cache their result for a short time: the default slot can be hot-swapped by the account manager, so the
 *   account behind a folder is not fixed.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { Clock } from "../../core/agent-ports.js";
import { EnvKey, processEnv, readEnv } from "../../core/env.js";

/** Holder of a reservation that is the assistant itself: it does not push the account to the end of the queue. */
export const ASSISTANT_RESERVATION_HOLDER = "assistant";
const ACCOUNT_HASH_LENGTH = 6;
/** How long a read stays valid before the disk is read again. */
export const ACCOUNT_REGISTRY_CACHE_MS = 30_000;
/** Size cap accepted for the files read (a real `.claude.json` can exceed hundreds of KB). */
const MAX_FILE_CHARS = 32 * 1024 * 1024;

export interface RegistryAccount {
  readonly id: string;
  /** Absolute account folder; `null` = default slot (`~/.claude`). */
  readonly configDir: string | null;
  readonly accountHash: string | null;
}

export interface RegistryDuplicateGroup {
  readonly accountHash: string;
  readonly accountIds: readonly string[];
}

export interface RegistryReservation {
  readonly accountId: string;
  readonly holder: string;
  /** Expiry instant (epoch ms). */
  readonly expiresAt: number;
}

export interface AccountRegistrySnapshot {
  readonly accounts: readonly RegistryAccount[];
  readonly duplicateGroups: readonly RegistryDuplicateGroup[];
  readonly reservations: readonly RegistryReservation[];
}

export interface AccountRegistryReader {
  /** Registry and reservations, or `null` when there is no usable registry (nothing changes for the queue). */
  read(): AccountRegistrySnapshot | null;
}

export interface AccountIdentityProbe {
  /** `accountHash` of the folder's account (`null` = default slot), or `null` when it cannot be determined. */
  hashOf(configDir: string | null): string | null;
}

/** Only the part of the daemon logger's `warn` that is needed. */
export interface AccountRegistryLogger {
  warn(fields: Record<string, unknown>, message: string): void;
}

/** Warning reasons (fixed log text, never file data). */
export const AccountRegistryWarning = {
  RegistryInvalid: "account registry unreadable or invalid; using the queue as configured",
  ReservationsInvalid: "account reservations unreadable or invalid; ignoring reservations",
  IdentityInvalid: "account folder identity unreadable; treating the account as unknown",
} as const;

const accountSchema = z.looseObject({
  id: z.string().min(1),
  configDir: z.string().min(1).nullable(),
  accountHash: z
    .string()
    .regex(/^[0-9a-f]{6}$/)
    .nullable(),
});
const registryFileSchema = z.looseObject({
  version: z.literal(1),
  accounts: z.array(accountSchema),
  duplicateGroups: z
    .array(z.looseObject({ accountHash: z.string(), accountIds: z.array(z.string().min(1)) }))
    .optional(),
});
const reservationsFileSchema = z.looseObject({
  version: z.literal(1),
  reservations: z.array(
    z.looseObject({
      accountId: z.string().min(1),
      holder: z.string().min(1),
      expiresAt: z.iso.datetime({ offset: true }),
    }),
  ),
});
/** Only `oauthAccount.accountUuid` matters in `.claude.json`; the rest of the file is discarded. */
const claudeJsonSchema = z.looseObject({ oauthAccount: z.unknown().optional() });
const oauthAccountSchema = z.looseObject({ accountUuid: z.string().min(1) });

type ReadResult<T> = { kind: "absent" } | { kind: "invalid" } | { kind: "ok"; value: T };

function readJson<T>(file: string, schema: z.ZodType<T>): ReadResult<T> {
  let text: string;
  try {
    text = readFileSync(file, { encoding: "utf8" });
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "absent" } : { kind: "invalid" };
  }
  if (text.length > MAX_FILE_CHARS) return { kind: "invalid" };
  try {
    const parsed = schema.safeParse(JSON.parse(text));
    return parsed.success ? { kind: "ok", value: parsed.data } : { kind: "invalid" };
  } catch {
    return { kind: "invalid" };
  }
}

/** Warn once per situation: the same corrupt file does not flood the log on every read. */
class WarnOnce {
  private readonly seen = new Set<string>();
  constructor(private readonly logger: AccountRegistryLogger | undefined) {}
  warn(message: string): void {
    if (this.seen.has(message)) return;
    this.seen.add(message);
    this.logger?.warn({}, message);
  }
  clear(message: string): void {
    this.seen.delete(message);
  }
}

/** First 6 hex chars of SHA-256(accountUuid): the same computation the account manager uses. */
export function hashAccountUuid(accountUuid: string): string {
  return createHash("sha256").update(accountUuid).digest("hex").slice(0, ACCOUNT_HASH_LENGTH);
}

/** Registry files: `$CCA_HOME` or `<home>/.claude-accounts` (the account manager's default). */
export function defaultAccountRegistryFiles(
  home: string,
  env: NodeJS.ProcessEnv = processEnv(),
): { registryFile: string; reservationsFile: string } {
  const dir = readEnv(EnvKey.ClaudeAccountsHome, env) ?? join(home, ".claude-accounts");
  return { registryFile: join(dir, "accounts.json"), reservationsFile: join(dir, "reservations.json") };
}

export interface FileAccountRegistryOptions {
  /** `accounts.json` (daemon default: `~/.claude-accounts/accounts.json`). */
  registryFile: string;
  /** `reservations.json` (daemon default: `~/.claude-accounts/reservations.json`). */
  reservationsFile: string;
  clock: Clock;
  logger?: AccountRegistryLogger;
  cacheMs?: number;
}

export class FileAccountRegistryReader implements AccountRegistryReader {
  private cached: { at: number; value: AccountRegistrySnapshot | null } | null = null;
  private readonly warnings: WarnOnce;
  constructor(private readonly options: FileAccountRegistryOptions) {
    this.warnings = new WarnOnce(options.logger);
  }

  read(): AccountRegistrySnapshot | null {
    const now = this.options.clock.now();
    const ttl = this.options.cacheMs ?? ACCOUNT_REGISTRY_CACHE_MS;
    if (this.cached && now - this.cached.at < ttl) return this.cached.value;
    const value = this.load();
    this.cached = { at: now, value };
    return value;
  }

  private load(): AccountRegistrySnapshot | null {
    const registry = readJson(this.options.registryFile, registryFileSchema);
    if (registry.kind === "absent") return null;
    if (registry.kind === "invalid") {
      this.warnings.warn(AccountRegistryWarning.RegistryInvalid);
      return null;
    }
    this.warnings.clear(AccountRegistryWarning.RegistryInvalid);
    const reservations = readJson(this.options.reservationsFile, reservationsFileSchema);
    if (reservations.kind === "invalid") this.warnings.warn(AccountRegistryWarning.ReservationsInvalid);
    else this.warnings.clear(AccountRegistryWarning.ReservationsInvalid);
    return {
      accounts: registry.value.accounts.map((account) => ({
        id: account.id,
        configDir: account.configDir === null ? null : resolve(account.configDir),
        accountHash: account.accountHash,
      })),
      duplicateGroups: (registry.value.duplicateGroups ?? []).map((group) => ({
        accountHash: group.accountHash,
        accountIds: group.accountIds,
      })),
      reservations:
        reservations.kind === "ok"
          ? reservations.value.reservations.map((entry) => ({
              accountId: entry.accountId,
              holder: entry.holder,
              expiresAt: Date.parse(entry.expiresAt),
            }))
          : [],
    };
  }
}

export interface FileAccountIdentityOptions {
  /** Home of the account owner: the default slot's `.claude.json` is `<home>/.claude.json`. */
  home: string;
  clock: Clock;
  logger?: AccountRegistryLogger;
  cacheMs?: number;
}

export class FileAccountIdentityProbe implements AccountIdentityProbe {
  private readonly cache = new Map<string, { at: number; hash: string | null }>();
  private readonly warnings: WarnOnce;
  constructor(private readonly options: FileAccountIdentityOptions) {
    this.warnings = new WarnOnce(options.logger);
  }

  hashOf(configDir: string | null): string | null {
    const file =
      configDir === null ? join(this.options.home, ".claude.json") : join(resolve(configDir), ".claude.json");
    const now = this.options.clock.now();
    const ttl = this.options.cacheMs ?? ACCOUNT_REGISTRY_CACHE_MS;
    const hit = this.cache.get(file);
    if (hit && now - hit.at < ttl) return hit.hash;
    const result = readJson(file, claudeJsonSchema);
    // A folder without a login (missing file or no `oauthAccount`) is not an error; a file that exists but cannot be read is.
    if (result.kind === "invalid") this.warnings.warn(AccountRegistryWarning.IdentityInvalid);
    const oauth = result.kind === "ok" ? oauthAccountSchema.safeParse(result.value.oauthAccount) : null;
    const hash = oauth?.success ? hashAccountUuid(oauth.data.accountUuid) : null;
    this.cache.set(file, { at: now, hash });
    return hash;
  }
}
