/**
 * TOTP seed in the macOS Keychain (service `wa-agent-assistant.totp`, account `owner`).
 * - Write: `security -i` reading the command from stdin, so the seed NEVER appears in argv (visible to `ps`).
 * - Read: `security find-generic-password -w` (the secret only leaves through stdout, read on every validation,
 *   with no cache).
 * The seed is stored as base32 text (printable), so reading with `-w` is unambiguous.
 * [unverified] The behavior of the real Keychain (no prompt, `-U`, quoting in interactive mode) is not covered by
 * the tests, which only use the fake runner. Errors never carry stdout, stderr or the seed.
 */
import { spawnSync } from "node:child_process";
import { base32Decode, base32Encode } from "./totp.js";

export const KEYCHAIN_SERVICE = "wa-agent-assistant.totp";
export const KEYCHAIN_ACCOUNT = "owner";
/** Exit code of `security` when the item does not exist. */
const ITEM_NOT_FOUND = 44;

/** Seed port: always synchronous (the secret screen must decide in the same tick). */
export interface SeedKeychain {
  /** The seed (a fresh copy on every call), or `null` when there is no item. Throws `KeychainError` on failure. */
  read(): Buffer | null;
  write(seed: Uint8Array): void;
  /** Existence only; does not print the secret. */
  exists(): boolean;
  remove(): void;
}

export class KeychainError extends Error {
  constructor(
    readonly operation: "read" | "write" | "remove" | "exists",
    readonly exitCode: number | null,
  ) {
    super(`Keychain ${operation} failed (exit ${exitCode ?? "none"})`);
    this.name = "KeychainError";
  }
}

export interface CommandResult {
  status: number | null;
  stdout: string;
}

/** Injectable command runner: `stdin` is the only channel for the secret. */
export type CommandRunner = (file: string, args: readonly string[], stdin?: string) => CommandResult;

const defaultRunner: CommandRunner = (file, args, stdin) => {
  const result = spawnSync(file, [...args], {
    input: stdin,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "ignore"],
    timeout: 10_000,
  });
  return { status: result.status, stdout: result.stdout ?? "" };
};

const BASE32_ONLY = /^[A-Z2-7]+$/;

export class MacKeychain implements SeedKeychain {
  constructor(private readonly run: CommandRunner = defaultRunner) {}

  read(): Buffer | null {
    const result = this.run("security", [
      "find-generic-password",
      "-s",
      KEYCHAIN_SERVICE,
      "-a",
      KEYCHAIN_ACCOUNT,
      "-w",
    ]);
    if (result.status === ITEM_NOT_FOUND) return null;
    if (result.status !== 0) throw new KeychainError("read", result.status);
    const seed = base32Decode(result.stdout.trim());
    if (!seed) throw new KeychainError("read", result.status);
    return seed;
  }

  write(seed: Uint8Array): void {
    const text = base32Encode(seed);
    // Defense against command injection into the stdin of `security -i`: only base32 goes on the line.
    if (!BASE32_ONLY.test(text)) throw new KeychainError("write", null);
    const command = `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${KEYCHAIN_ACCOUNT} -w ${text}\n`;
    const result = this.run("security", ["-i"], command);
    if (result.status !== 0) throw new KeychainError("write", result.status);
  }

  exists(): boolean {
    const result = this.run("security", [
      "find-generic-password",
      "-s",
      KEYCHAIN_SERVICE,
      "-a",
      KEYCHAIN_ACCOUNT,
    ]);
    if (result.status === 0) return true;
    if (result.status === ITEM_NOT_FOUND) return false;
    throw new KeychainError("exists", result.status);
  }

  remove(): void {
    const result = this.run("security", [
      "delete-generic-password",
      "-s",
      KEYCHAIN_SERVICE,
      "-a",
      KEYCHAIN_ACCOUNT,
    ]);
    if (result.status !== 0 && result.status !== ITEM_NOT_FOUND)
      throw new KeychainError("remove", result.status);
  }
}
