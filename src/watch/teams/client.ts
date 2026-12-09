/**
 * Teams client over the Teams CLI (`teams chats`, `teams messages` and `teams send`), without a shell, with a minimal
 * environment, deadline, output cap and `AbortSignal`. Message text only passes through here in memory: the caller
 * uses it at fire time and does not store it. A CLI error becomes `TeamsCliError` with the stderr CODE, never the
 * message; a send returns a `TeamsSendResult` decided by the exit code, the code and the reason (never by the text).
 */
import { type ChildProcess, spawn } from "node:child_process";
import { z } from "zod";
import { processEnv } from "../../core/env.js";
import {
  TEAMS_CHAT_TYPES,
  type TeamsChatInfo,
  type TeamsChatType,
  type TeamsClient,
  type TeamsMessageView,
  type TeamsSender,
  type TeamsSendResult,
  teamsChatRef,
} from "./contract.js";
import { extractErrorCode, StderrTail } from "./events.js";
import {
  assertPlainArgument,
  killChild,
  silentTeamsLogger,
  type TeamsSourceLogger,
  teamsChildEnv,
} from "./process-env.js";

/** Codes of the client itself; the others come from the Teams CLI (`NOT_LOGGED_IN`, `THROTTLED`, ...), read from stderr. */
export const TEAMS_CLI_FAILURES = {
  timeout: "TIMEOUT",
  outputTooLarge: "OUTPUT_TOO_LARGE",
  aborted: "ABORTED",
  spawnFailed: "SPAWN_FAILED",
  invalidOutput: "INVALID_OUTPUT",
  invalidInput: "INVALID_INPUT",
  /** The CLI exited with an error without an `error <CODE>:` line on stderr. */
  unknown: "UNKNOWN",
} as const;

export class TeamsCliError extends Error {
  constructor(readonly code: string) {
    super(`teams CLI failed: ${code}`);
    this.name = "TeamsCliError";
  }
}

export interface ProcessTeamsClientOptions {
  /** Absolute path of `teams`, or a name resolved on the PATH of the minimal environment. */
  command: string;
  env?: NodeJS.ProcessEnv;
  logger?: TeamsSourceLogger;
  /** Deadline of `teams chats` (default 30 s). */
  timeoutMs?: number;
  /** Deadline of `teams messages`, which runs at fire time (default 15 s). */
  messagesTimeoutMs?: number;
  /** Deadline of `teams send` (default 30 s). Past the deadline = uncertain result (it may have gone out). */
  sendTimeoutMs?: number;
  /** Default 4 MiB. */
  maxOutputBytes?: number;
  killGraceMs?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MESSAGES_TIMEOUT_MS = 15_000;
const DEFAULT_SEND_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const DEFAULT_KILL_GRACE_MS = 2_000;
const CHATS_PAGE_SIZE = 100;
const CHATS_MAX_PAGES = 10;

/** `Page<T>` of the Teams CLI: a new optional field does not change the contract, so it is tolerant; each item is validated separately. */
const pageSchema = z.looseObject({
  items: z.array(z.unknown()),
  nextCursor: z.string().nullable().optional(),
});
const chatItemSchema = z.looseObject({
  id: z.string().min(1),
  chatType: z.string(),
  topic: z.string().nullable().optional(),
});
const messageItemSchema = z.looseObject({
  id: z.string().min(1),
  createdAt: z.string(),
  from: z.looseObject({ displayName: z.string().nullable().optional() }).nullable().optional(),
  text: z.string(),
  kind: z.string(),
  deleted: z.boolean(),
  /**
   * Optional in the Teams CLI: the teams-web backend fills it from the owner's id; the Graph backend and older CLI
   * versions do not. When absent, the message counts as from a third party (the owner shows up in the notice like
   * anyone else).
   */
  fromSelf: z.boolean().optional(),
});

const CHAT_TYPE_SET: ReadonlySet<string> = new Set(TEAMS_CHAT_TYPES);
const chatTypeOf = (raw: string): TeamsChatType =>
  CHAT_TYPE_SET.has(raw) ? (raw as TeamsChatType) : "unknown";

/** What the child did: a failure reason of the client itself, or the exit code with stdout and the stderr tail. */
interface ExecOutcome {
  failure: string | null;
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

/** Teams CLI code for a send refusal (exits with code 3) and the reason for a target outside the approved list. */
const SEND_DENIED_CODE = "SEND_DENIED";
const TARGET_NOT_APPROVED = "target_not_approved";
/** Hourly limit of the Teams CLI: comes with its own code (`RATE_LIMITED`), refused before sending. */
const RATE_LIMITED_CODE = "RATE_LIMITED";

/**
 * Codes of the Teams CLI and of the client that guarantee NOTHING was sent: the CLI refuses in the offline phase or
 * before requesting the send (login, account, configuration, input), or the child never ran. Any other code (network,
 * server, deadline, exit without a code) is uncertain: the message may have gone out.
 */
const NOT_SENT_CODES: ReadonlySet<string> = new Set([
  "NOT_LOGGED_IN",
  "AUTH_ERROR",
  "AUTH_NOT_CONFIGURED",
  "ACCOUNT_NOT_FOUND",
  "NO_DEFAULT_ACCOUNT",
  "CONFIG_INVALID",
  "INVALID_INPUT",
  "NOT_FOUND",
  TEAMS_CLI_FAILURES.spawnFailed,
]);

const REASON_PREFIX = "reason: ";
const MAX_REASON_CHARS = 40;

/**
 * Reason from the `reason: <reason>` line of the Teams CLI stderr (lowercase and `_`), by the line's structure; the
 * error message is never read. With no line in that format, `null`.
 */
export function extractSendReason(stderr: string): string | null {
  const lines = stderr.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? "";
    if (!line.startsWith(REASON_PREFIX)) continue;
    const reason = line.slice(REASON_PREFIX.length).trimEnd();
    if (reason.length === 0 || reason.length > MAX_REASON_CHARS) continue;
    let valid = true;
    for (let c = 0; c < reason.length; c++) {
      const code = reason.charCodeAt(c);
      if (!((code >= 0x61 && code <= 0x7a) || code === 0x5f)) {
        valid = false;
        break;
      }
    }
    if (valid) return reason;
  }
  return null;
}

/** Send result from the exit code and the stderr code and reason (never from the text). */
function sendResultOf(done: ExecOutcome): TeamsSendResult {
  if (done.failure !== null) {
    return NOT_SENT_CODES.has(done.failure)
      ? { outcome: "refused", code: done.failure }
      : { outcome: "uncertain", code: done.failure };
  }
  if (done.exitCode === 0) return { outcome: "sent" };
  const code = extractErrorCode(done.stderr);
  if (code === SEND_DENIED_CODE) {
    const reason = extractSendReason(done.stderr);
    if (reason === TARGET_NOT_APPROVED) return { outcome: "target_not_approved" };
    return { outcome: "refused", code: reason ?? SEND_DENIED_CODE };
  }
  if (code === RATE_LIMITED_CODE) return { outcome: "refused", code: "rate_limited" };
  if (code !== null && NOT_SENT_CODES.has(code)) return { outcome: "refused", code };
  return { outcome: "uncertain", code: code ?? TEAMS_CLI_FAILURES.unknown };
}

export class ProcessTeamsClient implements TeamsClient, TeamsSender {
  private readonly logger: TeamsSourceLogger;
  private readonly timeoutMs: number;
  private readonly messagesTimeoutMs: number;
  private readonly sendTimeoutMs: number;
  private readonly maxOutputBytes: number;
  private readonly killGraceMs: number;

  constructor(private readonly opts: ProcessTeamsClientOptions) {
    this.logger = opts.logger ?? silentTeamsLogger;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.messagesTimeoutMs = opts.messagesTimeoutMs ?? DEFAULT_MESSAGES_TIMEOUT_MS;
    this.sendTimeoutMs = opts.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
    this.maxOutputBytes = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.killGraceMs = opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  }

  async listChats(account: string, signal?: AbortSignal): Promise<TeamsChatInfo[]> {
    this.assertAccount(account);
    const chats: TeamsChatInfo[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < CHATS_MAX_PAGES; page++) {
      const args = ["chats", "--account", account, "--json", "--limit", String(CHATS_PAGE_SIZE)];
      if (cursor !== null) args.push("--cursor", cursor);
      const { items, nextCursor } = await this.runPage(args, signal, this.timeoutMs);
      let skipped = 0;
      for (const item of items) {
        const parsed = chatItemSchema.safeParse(item);
        if (!parsed.success) {
          skipped++;
          continue;
        }
        chats.push({
          id: parsed.data.id,
          type: chatTypeOf(parsed.data.chatType),
          topic: parsed.data.topic ?? null,
        });
      }
      if (skipped > 0) this.logger.warn({ event: "teams_client_items_skipped", command: "chats", skipped });
      if (nextCursor === null) break;
      cursor = nextCursor;
    }
    return chats;
  }

  async listMessages(
    account: string,
    chatId: string,
    limit: number,
    signal?: AbortSignal,
  ): Promise<TeamsMessageView[]> {
    this.assertAccount(account);
    if (!Number.isInteger(limit) || limit < 1) throw new TeamsCliError(TEAMS_CLI_FAILURES.invalidInput);
    try {
      teamsChatRef(account, chatId); // only validates the id format before it becomes an argument
    } catch {
      throw new TeamsCliError(TEAMS_CLI_FAILURES.invalidInput);
    }
    const args = ["messages", chatId, "--account", account, "--json", "--limit", String(limit)];
    const { items } = await this.runPage(args, signal, this.messagesTimeoutMs);
    const messages: TeamsMessageView[] = [];
    let skipped = 0;
    for (const item of items) {
      const parsed = messageItemSchema.safeParse(item);
      const at = parsed.success ? Date.parse(parsed.data.createdAt) : Number.NaN;
      if (!parsed.success || Number.isNaN(at)) {
        skipped++;
        continue;
      }
      const m = parsed.data;
      if (m.kind !== "message" || m.deleted) continue;
      messages.push({
        id: m.id,
        at,
        author: m.from?.displayName ?? null,
        fromSelf: m.fromSelf ?? false,
        text: m.text,
      });
    }
    if (skipped > 0) this.logger.warn({ event: "teams_client_items_skipped", command: "messages", skipped });
    return messages;
  }

  private assertAccount(account: string): void {
    try {
      assertPlainArgument(account, "account");
    } catch {
      throw new TeamsCliError(TEAMS_CLI_FAILURES.invalidInput);
    }
  }

  private async runPage(
    args: string[],
    signal: AbortSignal | undefined,
    timeoutMs: number,
  ): Promise<{ items: unknown[]; nextCursor: string | null }> {
    const stdout = await this.run(args, signal, timeoutMs);
    let json: unknown;
    try {
      json = JSON.parse(stdout);
    } catch {
      throw new TeamsCliError(TEAMS_CLI_FAILURES.invalidOutput);
    }
    const page = pageSchema.safeParse(json);
    if (!page.success) throw new TeamsCliError(TEAMS_CLI_FAILURES.invalidOutput);
    return { items: page.data.items, nextCursor: page.data.nextCursor ?? null };
  }

  /**
   * Sends `text` to the chat through `teams send --account <a> --to <chatId> --stdin`: the text goes through stdin,
   * never as an argument (it does not show in `ps` nor become an option). The result is decided by the CODE of the
   * `error <CODE>:` line and the reason of the `reason:` line on stderr; the error message is never read. Nothing
   * here retries: the caller decides (and never resends an uncertain result).
   */
  async send(account: string, chatId: string, text: string, signal?: AbortSignal): Promise<TeamsSendResult> {
    this.assertAccount(account);
    try {
      teamsChatRef(account, chatId); // only validates the id format before it becomes an argument
    } catch {
      throw new TeamsCliError(TEAMS_CLI_FAILURES.invalidInput);
    }
    if (text.trim() === "") throw new TeamsCliError(TEAMS_CLI_FAILURES.invalidInput);
    const args = ["send", "--account", account, "--to", chatId, "--stdin"];
    const done = await this.exec(args, signal, this.sendTimeoutMs, text);
    return sendResultOf(done);
  }

  /** Runs `teams` and returns stdout; any failure becomes `TeamsCliError` after the child has exited. */
  private async run(args: string[], signal: AbortSignal | undefined, timeoutMs: number): Promise<string> {
    const done = await this.exec(args, signal, timeoutMs, null);
    if (done.failure !== null) throw new TeamsCliError(done.failure);
    if (done.exitCode !== 0) {
      throw new TeamsCliError(extractErrorCode(done.stderr) ?? TEAMS_CLI_FAILURES.unknown);
    }
    return done.stdout;
  }

  /**
   * Runs the child until it exits and returns what happened, without rejecting: `failure` is the client's own reason
   * (deadline, output cap, cancellation, failure to start); otherwise the exit code, stdout and the stderr tail.
   * `stdinText` (send only) is written to stdin and closed; without it stdin is ignored.
   */
  private exec(
    args: string[],
    signal: AbortSignal | undefined,
    timeoutMs: number,
    stdinText: string | null,
  ): Promise<ExecOutcome> {
    return new Promise<ExecOutcome>((resolve) => {
      const failed = (failure: string): ExecOutcome => ({ failure, exitCode: null, stdout: "", stderr: "" });
      if (signal?.aborted) {
        resolve(failed(TEAMS_CLI_FAILURES.aborted));
        return;
      }
      let child: ChildProcess;
      try {
        child = spawn(this.opts.command, args, {
          shell: false,
          env: teamsChildEnv(this.opts.env ?? processEnv()),
          stdio: [stdinText === null ? "ignore" : "pipe", "pipe", "pipe"],
        });
      } catch {
        resolve(failed(TEAMS_CLI_FAILURES.spawnFailed));
        return;
      }

      const out: Buffer[] = [];
      let outBytes = 0;
      const stderrTail = new StderrTail();
      let failure: string | null = null;
      let done = false;

      const finish = (outcome: ExecOutcome): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearTimeout(killTimer);
        signal?.removeEventListener("abort", onAbort);
        resolve(outcome);
      };
      let killTimer: NodeJS.Timeout | undefined;
      const abortWith = (code: string): void => {
        failure ??= code;
        killChild(child.pid, "SIGTERM");
        killTimer = setTimeout(() => killChild(child.pid, "SIGKILL"), this.killGraceMs);
      };
      const onAbort = (): void => abortWith(TEAMS_CLI_FAILURES.aborted);
      const timer = setTimeout(() => abortWith(TEAMS_CLI_FAILURES.timeout), timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });

      child.once("error", () => finish(failed(TEAMS_CLI_FAILURES.spawnFailed)));
      child.stdout?.on("data", (chunk: Buffer) => {
        if (failure !== null) return;
        outBytes += chunk.length;
        if (outBytes > this.maxOutputBytes) {
          out.length = 0;
          abortWith(TEAMS_CLI_FAILURES.outputTooLarge);
          return;
        }
        out.push(chunk);
      });
      child.stderr?.on("data", (chunk: Buffer) => stderrTail.feed(chunk));
      if (stdinText !== null && child.stdin) {
        // The child may exit before reading everything (EPIPE): the result comes from the exit code, not from the write.
        child.stdin.on("error", () => undefined);
        child.stdin.end(stdinText, "utf8");
      }
      child.once("close", (code) => {
        finish(
          failure !== null
            ? failed(failure)
            : {
                failure: null,
                exitCode: code,
                stdout: Buffer.concat(out).toString("utf8"),
                stderr: stderrTail.text(),
              },
        );
      });
    });
  }
}
