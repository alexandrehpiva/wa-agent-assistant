/**
 * Fake Keychain for the TOTP tests. Never touches the real Keychain.
 * - `FakeSecurityRunner` imitates the `security` binary (single item) and records the argv and stdin of every call,
 *   to prove that the seed only travels through stdin.
 * - `FakeSeedKeychain` is the in-memory `SeedKeychain` port, with injectable failure.
 */
import {
  type CommandResult,
  type CommandRunner,
  KeychainError,
  type SeedKeychain,
} from "../../src/secrets/keychain.js";
import { base32Encode } from "../../src/secrets/totp.js";

export interface RecordedCommand {
  file: string;
  args: readonly string[];
  stdin: string | undefined;
}

export class FakeSecurityRunner {
  readonly calls: RecordedCommand[] = [];
  /** Stored base32 text (the item). */
  stored: string | null = null;
  /** If set, every call ends with this status. */
  failStatus: number | null = null;

  readonly run: CommandRunner = (file, args, stdin): CommandResult => {
    this.calls.push({ file, args: [...args], stdin });
    if (this.failStatus !== null) return { status: this.failStatus, stdout: "" };
    if (file !== "security") return { status: 127, stdout: "" };
    const verb = args[0];
    if (verb === "-i") {
      for (const line of (stdin ?? "").split("\n").filter((l) => l.trim().length > 0)) {
        const words = line.trim().split(/\s+/);
        if (words[0] === "add-generic-password") {
          const at = words.indexOf("-w");
          this.stored = at >= 0 ? (words[at + 1] ?? null) : null;
        }
      }
      return { status: 0, stdout: "" };
    }
    if (verb === "find-generic-password") {
      if (this.stored === null) return { status: 44, stdout: "" };
      return { status: 0, stdout: args.includes("-w") ? `${this.stored}\n` : 'keychain: "login"\n' };
    }
    if (verb === "delete-generic-password") {
      if (this.stored === null) return { status: 44, stdout: "" };
      this.stored = null;
      return { status: 0, stdout: "" };
    }
    return { status: 1, stdout: "" };
  };

  /** Everything `security` received through argv, in a single string. */
  allArgv(): string {
    return this.calls.map((c) => [c.file, ...c.args].join(" ")).join("\n");
  }
}

export class FakeSeedKeychain implements SeedKeychain {
  private seed: Buffer | null = null;
  readSeedCalls = 0;
  failReads = false;

  constructor(seed?: Uint8Array) {
    if (seed) this.seed = Buffer.from(seed);
  }

  read(): Buffer | null {
    this.readSeedCalls += 1;
    if (this.failReads) throw new KeychainError("read", 1);
    return this.seed ? Buffer.from(this.seed) : null;
  }
  write(seed: Uint8Array): void {
    this.seed = Buffer.from(seed);
  }
  exists(): boolean {
    return this.seed !== null;
  }
  remove(): void {
    this.seed = null;
  }
  /** For tests that need to check the stored content. */
  storedBase32(): string | null {
    return this.seed ? base32Encode(this.seed) : null;
  }
}
