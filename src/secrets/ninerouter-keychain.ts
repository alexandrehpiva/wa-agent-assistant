/**
 * 9router API key in the Keychain (service `wa-agent-assistant.9router`, account `owner`). Written through
 * `security -i` (stdin); the value stored in the Keychain is the base64 of the key's UTF-8, so no characters can
 * be injected into the command. Reading returns the secret as text; it never enters config, argv or logs.
 */
import { spawnSync } from "node:child_process";
import { NINEROUTER_KEY_REF } from "../core/ninerouter-key-ref.js";
import { type CommandRunner, KeychainError } from "./keychain.js";

export const NINEROUTER_KEYCHAIN_SERVICE = "wa-agent-assistant.9router";
export const NINEROUTER_KEYCHAIN_ACCOUNT = "owner";
export { NINEROUTER_KEY_REF };

const ITEM_NOT_FOUND = 44;
const MAX_KEY_CHARS = 512;
const SAFE_B64 = /^[A-Za-z0-9+/]+=*$/;

export interface NineRouterKeyStore {
  read(): string | null;
  write(apiKey: string): void;
  exists(): boolean;
  remove(): void;
}

const defaultRunner: CommandRunner = (file, args, stdin) => {
  const result = spawnSync(file, [...args], {
    input: stdin,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "ignore"],
    timeout: 10_000,
  });
  return { status: result.status, stdout: result.stdout ?? "" };
};

export class MacNineRouterKeychain implements NineRouterKeyStore {
  constructor(private readonly run: CommandRunner = defaultRunner) {}

  read(): string | null {
    const result = this.run("security", [
      "find-generic-password",
      "-s",
      NINEROUTER_KEYCHAIN_SERVICE,
      "-a",
      NINEROUTER_KEYCHAIN_ACCOUNT,
      "-w",
    ]);
    if (result.status === ITEM_NOT_FOUND) return null;
    if (result.status !== 0) throw new KeychainError("read", result.status);
    const stored = result.stdout.trim();
    if (!SAFE_B64.test(stored)) throw new KeychainError("read", result.status);
    try {
      const text = Buffer.from(stored, "base64").toString("utf8");
      if (text.length === 0 || text.length > MAX_KEY_CHARS) throw new KeychainError("read", result.status);
      return text;
    } catch {
      throw new KeychainError("read", result.status);
    }
  }

  write(apiKey: string): void {
    if (apiKey.length === 0 || apiKey.length > MAX_KEY_CHARS) throw new KeychainError("write", null);
    if (apiKey.includes("\n") || apiKey.includes("\r") || apiKey.includes("\u0000"))
      throw new KeychainError("write", null);
    const stored = Buffer.from(apiKey, "utf8").toString("base64");
    if (!SAFE_B64.test(stored)) throw new KeychainError("write", null);
    const command = `add-generic-password -U -s ${NINEROUTER_KEYCHAIN_SERVICE} -a ${NINEROUTER_KEYCHAIN_ACCOUNT} -l ${NINEROUTER_KEYCHAIN_SERVICE} -w ${stored}\n`;
    const result = this.run("security", ["-i"], command);
    if (result.status !== 0) throw new KeychainError("write", result.status);
  }

  exists(): boolean {
    const result = this.run("security", [
      "find-generic-password",
      "-s",
      NINEROUTER_KEYCHAIN_SERVICE,
      "-a",
      NINEROUTER_KEYCHAIN_ACCOUNT,
    ]);
    if (result.status === 0) return true;
    if (result.status === ITEM_NOT_FOUND) return false;
    throw new KeychainError("exists", result.status);
  }

  remove(): void {
    const result = this.run("security", [
      "delete-generic-password",
      "-s",
      NINEROUTER_KEYCHAIN_SERVICE,
      "-a",
      NINEROUTER_KEYCHAIN_ACCOUNT,
    ]);
    if (result.status !== 0 && result.status !== ITEM_NOT_FOUND)
      throw new KeychainError("remove", result.status);
  }
}
