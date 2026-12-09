/**
 * Master key of the databases in the macOS login Keychain: service `wa-agent-assistant.db`, account `owner`,
 * written and read through the `security` tool, like the TOTP seed.
 * - Write: `security -i` reading the command from stdin, so the key NEVER appears in argv (visible to `ps`).
 * - Read: `security find-generic-password -w`. The item is created WITHOUT `-A` (any app) and WITHOUT `-T`
 *   (explicit list), so the access list trusts only its creator (`/usr/bin/security`): the daemon under launchd
 *   reads it without a dialog while the login Keychain is unlocked (the owner's session is open). This does NOT
 *   protect against another process of the same user, which can call the same `security` (a documented limit of
 *   the security model).
 * The recovery key is the master key itself in base32 with a checksum, for the owner to store in a password
 * manager as a manual step. Errors never carry stdout, stderr or the key.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { DB_KEY_BYTES, DbKeychainError, type DbKeyStore } from "../core/db-key.js";
import type { CommandRunner } from "./keychain.js";
import { base32Decode, base32Encode } from "./totp.js";

export const DB_KEY_SERVICE = "wa-agent-assistant.db";
export const DB_KEY_ACCOUNT = "owner";
/** Exit code of `security` when the item does not exist. */
const ITEM_NOT_FOUND = 44;
const BASE32_ONLY = /^[A-Z2-7]+$/;
const SAFE_NAME = /^[a-z0-9.-]+$/;

const defaultRunner: CommandRunner = (file, args, stdin) => {
  const result = spawnSync(file, [...args], {
    input: stdin,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "ignore"],
    timeout: 10_000,
  });
  return { status: result.status, stdout: result.stdout ?? "" };
};

export class MacDbKeychain implements DbKeyStore {
  constructor(
    private readonly run: CommandRunner = defaultRunner,
    private readonly service: string = DB_KEY_SERVICE,
    private readonly account: string = DB_KEY_ACCOUNT,
  ) {
    if (!SAFE_NAME.test(service) || !SAFE_NAME.test(account)) throw new Error("invalid Keychain item name");
  }

  read(): Buffer | null {
    const result = this.run("security", [
      "find-generic-password",
      "-s",
      this.service,
      "-a",
      this.account,
      "-w",
    ]);
    if (result.status === ITEM_NOT_FOUND) return null;
    if (result.status !== 0) throw new DbKeychainError("read", result.status);
    const key = base32Decode(result.stdout.trim());
    if (!key || key.length !== DB_KEY_BYTES) throw new DbKeychainError("read", result.status);
    return key;
  }

  write(key: Uint8Array): void {
    if (key.length !== DB_KEY_BYTES) throw new DbKeychainError("write", null);
    const text = base32Encode(key);
    // Defense against command injection into the stdin of `security -i`: only base32 and fixed names go on the line.
    if (!BASE32_ONLY.test(text)) throw new DbKeychainError("write", null);
    const command = `add-generic-password -U -s ${this.service} -a ${this.account} -l ${this.service} -w ${text}\n`;
    const result = this.run("security", ["-i"], command);
    if (result.status !== 0) throw new DbKeychainError("write", result.status);
  }

  exists(): boolean {
    const result = this.run("security", ["find-generic-password", "-s", this.service, "-a", this.account]);
    if (result.status === 0) return true;
    if (result.status === ITEM_NOT_FOUND) return false;
    throw new DbKeychainError("exists", result.status);
  }

  remove(): void {
    const result = this.run("security", ["delete-generic-password", "-s", this.service, "-a", this.account]);
    if (result.status !== 0 && result.status !== ITEM_NOT_FOUND)
      throw new DbKeychainError("remove", result.status);
  }
}

const RECOVERY_PREFIX = "WAK1";

function recoveryChecksum(key: Uint8Array): string {
  const digest = createHash("sha256").update("wa-agent-assistant/recovery").update(key).digest();
  return base32Encode(digest).slice(0, 4);
}

/**
 * Readable recovery key: `WAK1-XXXX-...-CCCC` (base32 of the master key in groups of 4, plus 4 checksum
 * characters). It is only printed by `wa db key recovery`, in an interactive terminal.
 */
export function formatRecoveryKey(master: Uint8Array): string {
  if (master.length !== DB_KEY_BYTES) throw new Error("database master key must be 32 bytes");
  const groups = base32Encode(master).match(/.{1,4}/g) ?? [];
  return [RECOVERY_PREFIX, ...groups, recoveryChecksum(master)].join("-");
}

/** Parses a typed recovery key (tolerates spaces, lowercase and hyphens). `null` if invalid. */
export function parseRecoveryKey(text: string): Buffer | null {
  const compact = text.toUpperCase().replace(/[\s-]/g, "");
  if (!compact.startsWith(RECOVERY_PREFIX)) return null;
  const rest = compact.slice(RECOVERY_PREFIX.length);
  if (rest.length <= 4) return null;
  const key = base32Decode(rest.slice(0, -4));
  if (!key || key.length !== DB_KEY_BYTES) return null;
  if (recoveryChecksum(key) !== rest.slice(-4)) return null;
  return key;
}
