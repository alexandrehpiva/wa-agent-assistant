/**
 * Teams source manager: decides which Teams accounts have a reader running and keeps one `TeamsEventsRunner` per
 * account. The set comes from the ACTIVE watches with a Teams target; `reconcile()` starts the new accounts and stops
 * the ones that left, and can be called as many times as needed (idempotent, one call at a time).
 *
 * It also finds the `teams` executable (launchd has a minimal PATH) and offers it as a lazy `TeamsClient`, so the
 * event reader and the fire-time read use the same command. Without the command nothing fails: the runner starts with
 * the bare name, the start fails (ENOENT) and it warns once with `start_failed`.
 */
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { processEnv } from "../../core/env.js";
import type { SqliteWatchStore } from "../store.js";
import { teamsSourceNotice } from "../text.js";
import { ProcessTeamsClient } from "./client.js";
import {
  parseTeamsChatRef,
  type TeamsChatInfo,
  type TeamsClient,
  type TeamsEventBatch,
  type TeamsEventSink,
  type TeamsMessageView,
  type TeamsSender,
  type TeamsSendResult,
  type TeamsSourceNotice,
} from "./contract.js";
import type { TeamsSourceLogger } from "./process-env.js";
import { TeamsEventsRunner, type TeamsEventsRunnerOptions, type TeamsRunnerStatus } from "./runner.js";

const RECONCILE_RETRY_MS = 60_000;

/** Name of the Teams CLI executable. */
export const TEAMS_COMMAND_NAME = "teams";

/** Usual folders outside the launchd PATH: user install, Homebrew (Apple Silicon and Intel) and the pnpm bin. */
export function usualBinDirs(home: string, env: NodeJS.ProcessEnv): string[] {
  const pnpmHome = env.PNPM_HOME && env.PNPM_HOME !== "" ? env.PNPM_HOME : join(home, "Library", "pnpm");
  return [join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", pnpmHome];
}

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Absolute PATH entries, in order: a relative (or empty) entry depends on the current folder and never counts. */
export function pathDirs(env: NodeJS.ProcessEnv): string[] {
  return (env.PATH ?? "").split(delimiter).filter((dir) => isAbsolute(dir));
}

/**
 * Path of `teams`: the configured one (absolute, unchecked: if it does not exist the start fails and the doctor shows
 * it); otherwise the first executable on the daemon's PATH and in the usual folders; `null` when there is none.
 */
export async function resolveTeamsCommand(input: {
  configured: string | null;
  env: NodeJS.ProcessEnv;
  home: string;
  /** Folders after the PATH (default: `usualBinDirs`); tests swap them so they do not depend on the machine running them. */
  usualDirs?: readonly string[];
}): Promise<string | null> {
  if (input.configured !== null) return input.configured;
  const dirs = [...pathDirs(input.env), ...(input.usualDirs ?? usualBinDirs(input.home, input.env))];
  for (const dir of dirs) {
    if (isAbsolute(dir) && (await isExecutable(join(dir, TEAMS_COMMAND_NAME))))
      return join(dir, TEAMS_COMMAND_NAME);
  }
  return null;
}

/** Variable source for the child: `teams` is a `#!/usr/bin/env node` script, so the PATH carries its folder and the usual ones. */
export function childEnvSource(command: string, home: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const dirs = [
    ...(isAbsolute(command) ? [dirname(command)] : []),
    ...pathDirs(env),
    ...usualBinDirs(home, env),
  ];
  return { ...env, PATH: [...new Set(dirs)].join(delimiter) };
}

export interface TeamsCommandSource {
  /** `assistant.watch.teamsCommand`: absolute path, or `null` to search. */
  configured: string | null;
  home: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * `TeamsClient` that resolves the command on the first call that finds it (each call retries while it is not found)
 * and delegates to a `ProcessTeamsClient`. Without the command it fails as the client would (`SPAWN_FAILED`), without
 * bringing the engine down.
 */
export class LazyTeamsClient implements TeamsClient, TeamsSender {
  private client: ProcessTeamsClient | null = null;

  constructor(
    private readonly source: TeamsCommandSource,
    private readonly logger?: TeamsSourceLogger,
  ) {}

  private async real(): Promise<ProcessTeamsClient> {
    if (this.client) return this.client;
    const env = this.source.env ?? processEnv();
    const found = await resolveTeamsCommand({ ...this.source, env });
    const command = found ?? TEAMS_COMMAND_NAME;
    const client = new ProcessTeamsClient({
      command,
      env: childEnvSource(command, this.source.home, env),
      ...(this.logger ? { logger: this.logger } : {}),
    });
    if (found !== null) this.client = client;
    return client;
  }

  async listChats(account: string, signal?: AbortSignal): Promise<TeamsChatInfo[]> {
    return (await this.real()).listChats(account, signal);
  }

  async listMessages(
    account: string,
    chatId: string,
    limit: number,
    signal?: AbortSignal,
  ): Promise<TeamsMessageView[]> {
    return (await this.real()).listMessages(account, chatId, limit, signal);
  }

  async send(account: string, chatId: string, text: string, signal?: AbortSignal): Promise<TeamsSendResult> {
    return (await this.real()).send(account, chatId, text, signal);
  }
}

export interface TeamsSourceManagerDeps {
  store: SqliteWatchStore;
  /** Hands the batch to the engine (stores bursts and cursor in one transaction). */
  ingest(batch: TeamsEventBatch): Promise<void>;
  /** Talks to the owner, in their own chat. */
  sendSelf(text: string): Promise<void>;
  command: TeamsCommandSource;
  logger: TeamsSourceLogger;
  /** Retry of a failed `reconcile` (default 60 s). */
  retryMs?: number;
  /** Runner tuning (backoffs, deadlines): tests use short times. */
  runnerOptions?: Partial<
    Omit<TeamsEventsRunnerOptions, "command" | "account" | "store" | "sink" | "env" | "logger">
  >;
}

export class TeamsSourceManager {
  private readonly runners = new Map<string, TeamsEventsRunner>();
  private chain: Promise<void> = Promise.resolve();
  private stopped = false;
  private retryTimer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: TeamsSourceManagerDeps) {}

  /** Accounts with an active watch that has a Teams target. */
  activeAccounts(): string[] {
    const accounts = new Set<string>();
    for (const job of this.deps.store.listJobs()) {
      if (job.state !== "active") continue;
      for (const target of this.deps.store.targets(job.id)) {
        const ref = parseTeamsChatRef(target.chatJid);
        if (ref) accounts.add(ref.account);
      }
    }
    return [...accounts].sort();
  }

  /** Starts the missing readers and stops the surplus ones. Consecutive calls wait for the previous one; never rejects (logs). */
  reconcile(): Promise<void> {
    const next = this.chain
      .then(() => this.reconcileNow())
      .catch((error: unknown) => {
        this.deps.logger.warn({
          event: "teams_reconcile_failed",
          errorName: error instanceof Error ? error.name : "unknown",
        });
        this.scheduleRetry();
      });
    this.chain = next;
    return next;
  }

  /** Failed: retries silently, once per interval, until it works (or the daemon stops). */
  private scheduleRetry(): void {
    if (this.stopped || this.retryTimer !== null) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.reconcile();
    }, this.deps.retryMs ?? RECONCILE_RETRY_MS);
    this.retryTimer.unref();
  }

  /** Accepts `reconcile` again and applies it. Used when the watches start. */
  start(): Promise<void> {
    this.stopped = false;
    return this.reconcile();
  }

  /** Stops all children; resolves only when none exists anymore. After that `reconcile` starts nothing. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    // The children get the signal right away; whatever an in-flight `reconcile` still starts is stopped right after.
    const stopping = this.drain();
    await this.chain;
    await Promise.all([stopping, this.drain()]);
  }

  private drain(): Promise<unknown> {
    const running = [...this.runners.values()];
    this.runners.clear();
    return Promise.all(running.map((runner) => runner.stop()));
  }

  /** Snapshot of the running readers (state and counts, never content). */
  status(): TeamsRunnerStatus[] {
    return [...this.runners.values()].map((runner) => runner.status());
  }

  private async reconcileNow(): Promise<void> {
    if (this.stopped) return;
    const wanted = new Set(this.activeAccounts());
    for (const [account, runner] of [...this.runners]) {
      if (wanted.has(account)) continue;
      this.runners.delete(account);
      await runner.stop();
    }
    for (const account of wanted) {
      if (this.runners.has(account) || this.stopped) continue;
      const runner = await this.createRunner(account);
      if (this.stopped) return;
      this.runners.set(account, runner);
      runner.start();
    }
  }

  private async createRunner(account: string): Promise<TeamsEventsRunner> {
    const { command: source, store, logger } = this.deps;
    const env = source.env ?? processEnv();
    const found = await resolveTeamsCommand({ ...source, env });
    if (found === null) logger.warn({ event: "teams_command_not_found", account });
    const command = found ?? TEAMS_COMMAND_NAME;
    const sink: TeamsEventSink = {
      handleBatch: (batch) => this.deps.ingest(batch),
      notice: (kind: TeamsSourceNotice, noticeAccount: string) =>
        this.deps.sendSelf(teamsSourceNotice(kind, noticeAccount)),
    };
    return new TeamsEventsRunner({
      ...this.deps.runnerOptions,
      command,
      account,
      store,
      sink,
      logger,
      env: childEnvSource(command, source.home, env),
    });
  }
}
