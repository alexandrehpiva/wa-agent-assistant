/** Context shared by the commands: injectable dependencies, output, confirmation and error handling. */
import type { Command } from "commander";
import type { WaApi } from "../core/api.js";
import { type ErrorCode, type PolicyConfig, WaError } from "../core/types.js";
import type { Locale } from "../i18n/locales.js";
import type { DoctorEnv } from "./doctor.js";
import type { McpConfigOptions } from "./mcp-config.js";

export const EXIT = { ok: 0, error: 1, usage: 2, policyDenied: 3, notConnected: 4 } as const;

/** Usage error (missing/invalid argument, confirmation required): exits with code 2. */
export class UsageError extends Error {
  constructor(
    message: string,
    public readonly hint?: string,
  ) {
    super(message);
    this.name = "UsageError";
  }
}

/** Expected command failure (login timeout, doctor check): exits with code 1. */
export class CommandFailure extends Error {
  constructor(
    message: string,
    public readonly hint?: string,
  ) {
    super(message);
    this.name = "CommandFailure";
  }
}

export interface CliIo {
  out: (text: string) => void;
  err: (text: string) => void;
  /** stdin and stdout are TTYs: only then is confirmation asked. */
  interactive: boolean;
  readStdin: () => Promise<string>;
  /** Asks the human a yes/no question. */
  confirm: (question: string) => Promise<boolean>;
}

export interface DaemonState {
  running: boolean;
  pid: number | null;
  version: string | null;
}

export interface DaemonControl {
  start: () => Promise<DaemonState & { alreadyRunning: boolean }>;
  stop: () => Promise<{ wasRunning: boolean }>;
  status: () => Promise<DaemonState>;
  /** Last lines of daemon.log. */
  logs: (lines: number) => Promise<string>;
  /** Hidden `wa daemon run` entry: runs the daemon in this process (used by auto-start). */
  run: () => Promise<void>;
}

export interface PolicyAccess {
  /** Path of config.json, for messages. */
  configPath: string;
  read: () => Promise<PolicyConfig>;
  /**
   * Merges the patch (partial, deep-merged in `rateLimits`), validates it and writes with mode 0600.
   * `reloaded` = the running daemon has already applied the new policy.
   */
  update: (patch: Record<string, unknown>) => Promise<{ policy: PolicyConfig; reloaded: boolean }>;
}

/** The language setting: the two sources the CLI reads, and the write that also asks a running daemon to reload. */
export interface LanguageAccess {
  /** Path of config.json, for messages. */
  configPath: string;
  /** Raw values, not validated: `pickLocale` reports the unsupported ones. */
  read: () => Promise<{ env: string | undefined; config: string | undefined }>;
  /** Saves `language` and, with the daemon running, asks it to reload the configuration (never restarts it). */
  save: (locale: Locale) => Promise<{ reloaded: boolean; reloadError?: string }>;
}

export interface CliDeps {
  /** The ready API, or a function that obtains it (daemon auto-start) only when a command needs it. */
  api: WaApi | (() => Promise<WaApi>);
  io: CliIo;
  daemon: DaemonControl;
  policy: PolicyAccess;
  /** `wa lang`; absent in tests that do not exercise it. */
  language?: LanguageAccess;
  doctorEnv: DoctorEnv;
  mcp: McpConfigOptions;
  now: () => number;
  /** `assistant.timezone` from the config (`null` = the computer's time zone); absent in tests = `null`. */
  assistantTimeZone?: () => Promise<string | null>;
  sleep: (ms: number) => Promise<void>;
  version: string;
}

export interface Call {
  args: string[];
  /** The command's options plus the global ones (`--json`). */
  // biome-ignore lint/suspicious/noExplicitAny: values come from commander and are cast per command
  opts: Record<string, any>;
  json: boolean;
}

export class CliContext {
  constructor(readonly deps: CliDeps) {}

  api(): Promise<WaApi> {
    const { api } = this.deps;
    return typeof api === "function" ? api() : Promise.resolve(api);
  }

  now(): number {
    return this.deps.now();
  }

  /** Time zone used to show times to the user: the configured one, or `null` for the computer's. */
  timeZone(): Promise<string | null> {
    return this.deps.assistantTimeZone?.() ?? Promise.resolve(null);
  }

  print(text: string): void {
    this.deps.io.out(`${text}\n`);
  }

  warn(text: string): void {
    this.deps.io.err(`${text}\n`);
  }

  /** `--json`: prints the raw data; otherwise the human-readable text. */
  async emit(call: Call, data: unknown, human: () => string | Promise<string>): Promise<void> {
    this.print(call.json ? JSON.stringify(data, null, 2) : await human());
  }

  /** Requires confirmation for a destructive action, unless `--yes`. */
  async confirmDestructive(call: Call, question: string): Promise<void> {
    if (call.opts.yes) return;
    if (!this.deps.io.interactive) {
      throw new UsageError(
        `Confirmation required: ${question}`,
        "Re-run with --yes to confirm non-interactively.",
      );
    }
    if (!(await this.deps.io.confirm(question))) throw new UsageError("Aborted: nothing was changed.");
  }

  /** Registers a command action, handing it an already normalized `Call`. */
  action(cmd: Command, fn: (call: Call) => Promise<void>): Command {
    return cmd.action(async (...raw: unknown[]) => {
      const command = raw[raw.length - 1] as Command;
      const args = raw
        .slice(0, -2)
        .flat()
        .filter((value) => value !== undefined && value !== null)
        .map(String);
      const opts = command.optsWithGlobals();
      await fn({ args, opts, json: Boolean(opts.json) });
    });
  }
}

const CLI_HINTS: Partial<Record<ErrorCode, string>> = {
  POLICY_DENIED:
    "The safety policy blocks this. See it with `wa policy show`; change it with `wa policy set mode <readonly|interact|draft|send>` (and `wa policy allow <number>` for recipients).",
  NOT_CONNECTED: "Check `wa status`; if it says logged out or awaiting login, run `wa login`.",
  LOGGED_OUT: "The session was unlinked. Run `wa login` and scan the QR code again.",
  AMBIGUOUS_CHAT: "Several chats match that name: repeat the command with the JID or phone number.",
  NOT_FOUND: "Check the identifier with `wa chats`, `wa contacts <name>` or `wa messages <chat>`.",
  RATE_LIMITED: "Wait before sending again; limits are shown by `wa policy show`.",
};

export interface FailureReport {
  exitCode: number;
  code: string;
  message: string;
  hint?: string;
}

const CONNECTION_CODES = new Set(["ECONNREFUSED", "ENOENT", "ECONNRESET", "EPIPE", "ECONNABORTED"]);

function isConnectionFailure(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current; depth += 1) {
    if (current instanceof WaError && current.details?.reason === "daemon_unreachable") return true;
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && CONNECTION_CODES.has(code)) return true;
    if (current instanceof Error && current.name === "DaemonUnavailableError") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** Classifies an error into exit code, message and hint. */
export function classifyFailure(error: unknown): FailureReport {
  if (error instanceof UsageError) {
    return { exitCode: EXIT.usage, code: "USAGE", message: error.message, hint: error.hint };
  }
  if (error instanceof CommandFailure) {
    return { exitCode: EXIT.error, code: "FAILED", message: error.message, hint: error.hint };
  }
  if (isConnectionFailure(error)) {
    return {
      exitCode: EXIT.notConnected,
      code: "DAEMON_UNAVAILABLE",
      message: "Cannot reach the wa daemon.",
      hint: "Run `wa daemon start`, or `wa doctor` to diagnose.",
    };
  }
  if (error instanceof WaError) {
    const exitCode =
      error.code === "POLICY_DENIED"
        ? EXIT.policyDenied
        : error.code === "NOT_CONNECTED" || error.code === "LOGGED_OUT"
          ? EXIT.notConnected
          : error.code === "INVALID_INPUT"
            ? EXIT.usage
            : EXIT.error;
    return { exitCode, code: error.code, message: error.message, hint: CLI_HINTS[error.code] };
  }
  return {
    exitCode: EXIT.error,
    code: "INTERNAL",
    message: error instanceof Error ? error.message : String(error),
  };
}
