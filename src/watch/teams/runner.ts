/**
 * Teams reader as a child process: runs `teams events --account <a> --follow --json` without a shell and with a
 * minimal environment, validates the NDJSON, hands each batch to the sink and only then reads the next one, and
 * restarts the child with backoff. One runner per account. The runner does not keep the cursor: the sink stores it
 * (in the same transaction as the batch); on each start the cursor comes from the store. What the child prints is
 * treated as data: no line content in logs, no interpretation of the stderr text (only the CODE of the
 * `error <CODE>:` line).
 */
import { type ChildProcess, spawn } from "node:child_process";
import { processEnv } from "../../core/env.js";
import type { TeamsEventSink, TeamsInboundEvent, TeamsSourceNotice, TeamsSourceStore } from "./contract.js";
import {
  extractErrorCode,
  type NdjsonItem,
  NdjsonLineReader,
  parseTeamsLine,
  StderrTail,
  TEAMS_INVALID_INPUT_CODE,
  TEAMS_LOGIN_ERROR_CODES,
} from "./events.js";
import {
  assertPlainArgument,
  killChild,
  silentTeamsLogger,
  type TeamsSourceLogger,
  teamsChildEnv,
} from "./process-env.js";

export const TEAMS_RUNNER_STATES = ["running", "backoff", "login_expired", "stopped"] as const;
export type TeamsRunnerState = (typeof TEAMS_RUNNER_STATES)[number];

/** Snapshot of the reader for `wa doctor`: only state and counts, never content. */
export interface TeamsRunnerStatus {
  account: string;
  state: TeamsRunnerState;
  /** Epoch in ms of the last valid cursor line; `null` if none yet. */
  lastCursorAt: number | null;
  /** How many times the child was started again after the first start. */
  restarts: number;
  /** Error code of the child's last exit (`NOT_LOGGED_IN`, ...), if any. */
  lastErrorCode: string | null;
  /** Lines dropped by validation since the start. */
  invalidLines: number;
}

export interface TeamsEventsRunnerOptions {
  /** Absolute path of `teams`, or a name resolved on the PATH of the child's minimal environment. */
  command: string;
  account: string;
  store: TeamsSourceStore;
  sink: TeamsEventSink;
  logger?: TeamsSourceLogger;
  /** Where the child's variables come from (default: the process environment, via `core/env`); only allowed ones pass. */
  env?: NodeJS.ProcessEnv;
  /** Exponential backoff of failures: base and cap (default 2 s and 5 min). */
  restartBaseMs?: number;
  restartMaxMs?: number;
  /** Silent retry after an expired login, and cadence after `start_failed` (default 10 min). */
  loginRetryMs?: number;
  slowRetryMs?: number;
  /** `start_failed`: this number of unsuccessful starts within the window (default 5 in 60 s). */
  startFailureThreshold?: number;
  startFailureWindowMs?: number;
  /**
   * How long the child must stay alive, after a delivered batch, for the start to count as stable (resets the
   * backoff and the slow mode; default 60 s). A child that prints a cursor and exits right away counts as a start
   * failure.
   */
  stableAfterMs?: number;
  /** Wait between SIGTERM and SIGKILL when shutting the child down. */
  killGraceMs?: number;
  /** Source of the jitter, in [0, 1). */
  random?: () => number;
}

const DEFAULT_RESTART_BASE_MS = 2_000;
const DEFAULT_RESTART_MAX_MS = 5 * 60_000;
const DEFAULT_SLOW_RETRY_MS = 10 * 60_000;
const DEFAULT_START_FAILURE_THRESHOLD = 5;
const DEFAULT_START_FAILURE_WINDOW_MS = 60_000;
const DEFAULT_KILL_GRACE_MS = 5_000;
const DEFAULT_STABLE_AFTER_MS = 60_000;

type ChildOutcome =
  | { kind: "exited"; errorCode: string | null; sawCursor: boolean; livedMs: number }
  | { kind: "spawn_failed" }
  | { kind: "sink_failed" }
  | { kind: "contract_changed" }
  | { kind: "stopped" };

/** Why the runner itself took the child down. */
type KillReason = "sink_failed" | "contract_changed";

export class TeamsEventsRunner {
  private readonly logger: TeamsSourceLogger;
  private readonly restartBaseMs: number;
  private readonly restartMaxMs: number;
  private readonly loginRetryMs: number;
  private readonly slowRetryMs: number;
  private readonly failureThreshold: number;
  private readonly failureWindowMs: number;
  private readonly killGraceMs: number;
  private readonly stableAfterMs: number;
  private readonly random: () => number;

  private loop: Promise<void> | null = null;
  private stopRequested = false;
  private child: ChildProcess | null = null;
  private wake: (() => void) | null = null;

  private state: TeamsRunnerState = "stopped";
  private lastCursorAt: number | null = null;
  private restarts = 0;
  private spawnCount = 0;
  private lastErrorCode: string | null = null;
  private invalidLines = 0;

  private backoffAttempt = 0;
  private startFailures: number[] = [];
  private slowMode = false;

  constructor(private readonly opts: TeamsEventsRunnerOptions) {
    assertPlainArgument(opts.account, "account");
    this.logger = opts.logger ?? silentTeamsLogger;
    this.restartBaseMs = opts.restartBaseMs ?? DEFAULT_RESTART_BASE_MS;
    this.restartMaxMs = opts.restartMaxMs ?? DEFAULT_RESTART_MAX_MS;
    this.loginRetryMs = opts.loginRetryMs ?? DEFAULT_SLOW_RETRY_MS;
    this.slowRetryMs = opts.slowRetryMs ?? DEFAULT_SLOW_RETRY_MS;
    this.failureThreshold = opts.startFailureThreshold ?? DEFAULT_START_FAILURE_THRESHOLD;
    this.failureWindowMs = opts.startFailureWindowMs ?? DEFAULT_START_FAILURE_WINDOW_MS;
    this.killGraceMs = opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    this.stableAfterMs = opts.stableAfterMs ?? DEFAULT_STABLE_AFTER_MS;
    this.random = opts.random ?? Math.random;
  }

  status(): TeamsRunnerStatus {
    return {
      account: this.opts.account,
      state: this.state,
      lastCursorAt: this.lastCursorAt,
      restarts: this.restarts,
      lastErrorCode: this.lastErrorCode,
      invalidLines: this.invalidLines,
    };
  }

  /** Starts the reader; calling it again while it runs does nothing. */
  start(): void {
    if (this.loop !== null) return;
    this.stopRequested = false;
    this.loop = this.run().finally(() => {
      this.loop = null;
      this.state = "stopped";
    });
  }

  /** Stops: SIGTERM to the child, SIGKILL after the deadline, and resolves only when it no longer exists. */
  async stop(): Promise<void> {
    this.stopRequested = true;
    this.wake?.();
    if (this.child !== null) this.terminate(this.child);
    await this.loop;
  }

  // ---- start loop ---------------------------------------------------------------------------------

  private async run(): Promise<void> {
    while (!this.stopRequested) {
      let delay: number | null;
      try {
        delay = await this.cycle();
      } catch (error) {
        this.logger.error({ event: "teams_source_cycle_failed", errorName: errorName(error) });
        delay = this.nextBackoff();
      }
      if (delay === null || this.stopRequested) return;
      if (this.state !== "login_expired") this.state = "backoff";
      await this.sleep(delay);
    }
  }

  /** One start of the child and the decision of what to do next; returns the wait until the next one, or `null` to stop. */
  private async cycle(): Promise<number | null> {
    const { account, store } = this.opts;
    const cursor = store.loadCursor(account);
    const outcome = await this.runChild(cursor);
    if (outcome.kind === "stopped") return null;
    if (outcome.kind === "contract_changed") {
      await this.noticeOnce("contract_changed");
      return null;
    }
    if (outcome.kind === "sink_failed") return this.nextBackoff();

    const errorCode = outcome.kind === "exited" ? outcome.errorCode : null;
    this.lastErrorCode = errorCode;
    if (errorCode !== null && TEAMS_LOGIN_ERROR_CODES.includes(errorCode)) {
      this.state = "login_expired";
      await this.noticeOnce("login_expired");
      return this.loginRetryMs;
    }
    if (errorCode === TEAMS_INVALID_INPUT_CODE && cursor !== null) {
      store.clearCursor(account);
      await this.noticeFact("cursor_invalid");
      return 0;
    }
    if (outcome.kind === "exited" && outcome.sawCursor && outcome.livedMs >= this.stableAfterMs) {
      this.markStable();
    } else if (await this.registerStartFailure()) {
      return this.slowRetryMs;
    }
    if (this.slowMode) return this.slowRetryMs;
    return this.nextBackoff();
  }

  /** Start failure (exited without a valid cursor, or before becoming stable). `true` when already in slow mode. */
  private async registerStartFailure(): Promise<boolean> {
    const now = Date.now();
    this.startFailures = this.startFailures.filter((at) => now - at < this.failureWindowMs);
    this.startFailures.push(now);
    if (this.startFailures.length >= this.failureThreshold) {
      this.slowMode = true;
      await this.noticeOnce("start_failed");
    }
    return this.slowMode;
  }

  /** Exponential backoff with jitter, between half and the whole step, bounded by the cap. */
  private nextBackoff(): number {
    const step = Math.min(this.restartMaxMs, this.restartBaseMs * 2 ** Math.min(this.backoffAttempt, 30));
    this.backoffAttempt++;
    return Math.floor(step * (0.5 + this.random() * 0.5));
  }

  private sleep(ms: number): Promise<void> {
    if (ms <= 0 || this.stopRequested) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.wake = null;
        resolve();
      }, ms);
      this.wake = () => {
        clearTimeout(timer);
        this.wake = null;
        resolve();
      };
    });
  }

  // ---- notices ------------------------------------------------------------------------------------

  /** Episode notice: once, stored in the store only after delivery (if it rejects, it retries on the next episode). */
  private async noticeOnce(notice: TeamsSourceNotice): Promise<void> {
    const { account, store } = this.opts;
    if (store.noticeGiven(account, notice)) return;
    if (await this.sendNotice(notice)) store.markNotice(account, notice);
  }

  /** Notice of a new fact (each `gap`, each refused cursor): no flag. */
  private async noticeFact(notice: TeamsSourceNotice): Promise<void> {
    await this.sendNotice(notice);
  }

  private async sendNotice(notice: TeamsSourceNotice): Promise<boolean> {
    try {
      await this.opts.sink.notice(notice, this.opts.account);
      return true;
    } catch (error) {
      this.logger.warn({ event: "teams_source_notice_failed", notice, errorName: errorName(error) });
      return false;
    }
  }

  // ---- child process ------------------------------------------------------------------------------

  private runChild(cursor: string | null): Promise<ChildOutcome> {
    const { account } = this.opts;
    const args = ["events", "--account", account, "--follow", "--json"];
    if (cursor !== null) args.push("--cursor", cursor);

    return new Promise<ChildOutcome>((resolve) => {
      let child: ChildProcess;
      try {
        // No shell, arguments as a list, minimal environment; stays in the daemon's process group (the service manager cleans it up if the daemon dies).
        child = spawn(this.opts.command, args, {
          shell: false,
          env: teamsChildEnv(this.opts.env ?? processEnv()),
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error) {
        this.logger.warn({ event: "teams_source_spawn_failed", account, errorName: errorName(error) });
        resolve({ kind: "spawn_failed" });
        return;
      }
      this.child = child;
      if (this.spawnCount++ > 0) this.restarts++;
      if (this.state !== "login_expired") this.state = "running";
      this.logger.info({ event: "teams_source_started", account, withCursor: cursor !== null });

      const startedAt = Date.now();
      const run: RunState = {
        startedAt,
        dirty: false,
        sawCursor: false,
        discard: false,
        killedFor: null as KillReason | null,
        batch: [] as TeamsInboundEvent[],
      };
      const reader = new NdjsonLineReader();
      const stderrTail = new StderrTail();
      let settled = false;
      let inflight: Promise<void> = Promise.resolve();

      const settle = (outcome: ChildOutcome): void => {
        if (settled) return;
        settled = true;
        this.child = null;
        resolve(outcome);
      };
      const kill = (reason: KillReason): void => {
        run.killedFor ??= reason;
        run.discard = true;
        this.terminate(child);
      };

      child.once("error", (error: NodeJS.ErrnoException) => {
        this.logger.warn({ event: "teams_source_spawn_failed", account, code: error.code ?? "unknown" });
        settle({ kind: "spawn_failed" });
      });
      child.stderr?.on("data", (chunk: Buffer) => stderrTail.feed(chunk));
      child.stdout?.on("data", (chunk: Buffer) => {
        const items = reader.feed(chunk);
        if (items.length === 0) return;
        // One batch at a time: while the sink works, the child is not read (the pipe applies backpressure).
        child.stdout?.pause();
        inflight = inflight
          .then(() => this.handleItems(items, run, kill))
          .finally(() => child.stdout?.resume());
      });
      child.once("close", () => {
        void inflight.then(() => {
          if (this.stopRequested) return settle({ kind: "stopped" });
          if (run.killedFor !== null) return settle({ kind: run.killedFor });
          settle({
            kind: "exited",
            errorCode: extractErrorCode(stderrTail.text()),
            sawCursor: run.sawCursor,
            livedMs: Date.now() - startedAt,
          });
        });
      });
    });
  }

  /** Takes the child down: SIGTERM to the pid and, after the deadline, SIGKILL. */
  private terminate(child: ChildProcess): void {
    killChild(child.pid, "SIGTERM");
    const timer = setTimeout(() => killChild(child.pid, "SIGKILL"), this.killGraceMs);
    child.once("close", () => clearTimeout(timer));
  }

  private async handleItems(
    items: NdjsonItem[],
    run: RunState,
    kill: (reason: KillReason) => void,
  ): Promise<void> {
    for (const item of items) {
      if (run.discard) return;
      try {
        await this.handleItem(item, run, kill);
      } catch (error) {
        // Sink or store failure: the child goes down, the backoff applies and the next start uses the persisted cursor.
        this.logger.warn({
          event: "teams_source_batch_failed",
          account: this.opts.account,
          errorName: errorName(error),
        });
        kill("sink_failed");
        return;
      }
    }
  }

  private async handleItem(
    item: NdjsonItem,
    run: RunState,
    kill: (reason: KillReason) => void,
  ): Promise<void> {
    const { account, sink } = this.opts;
    const parsed =
      item.kind === "too_long"
        ? ({ kind: "invalid", reason: "too_long" } as const)
        : parseTeamsLine(item.text);
    if (parsed.kind === "invalid") return this.rejectLine(run, parsed.reason, kill);
    if (parsed.kind === "event") {
      if (parsed.event.account !== account) return this.rejectLine(run, "invalid_shape", kill);
      run.batch.push(parsed.event);
      return;
    }
    if (parsed.account !== account) return this.rejectLine(run, "invalid_shape", kill);

    this.lastCursorAt = Date.now();
    if (!run.sawCursor) {
      run.sawCursor = true;
      this.onSourceHealthy();
    }
    const events = run.batch;
    run.batch = [];
    await sink.handleBatch({ account, events, cursor: parsed.cursor, gap: parsed.gap });
    this.logger.debug({ event: "teams_source_batch", account, events: events.length, gap: parsed.gap });
    // A line dropped since the previous batch: a message may be missing; the owner is warned (no retry).
    const lostLines = run.dirty;
    run.dirty = false;
    if (parsed.gap || lostLines) await this.noticeFact("gap");
    if (Date.now() - run.startedAt >= this.stableAfterMs) this.markStable();
  }

  private rejectLine(run: RunState, reason: string, kill: (reason: KillReason) => void): void {
    this.invalidLines++;
    run.dirty = true;
    this.logger.warn({ event: "teams_source_invalid_line", account: this.opts.account, reason });
    if (reason === "contract_changed") kill("contract_changed");
  }

  /** A valid cursor line arrived: the login is back and the contract is the known one; the episodes of those notices end. */
  private onSourceHealthy(): void {
    const { account, store } = this.opts;
    this.state = "running";
    for (const notice of ["login_expired", "contract_changed"] as const) {
      if (store.noticeGiven(account, notice)) store.clearNotice(account, notice);
    }
  }

  /** The child stayed alive and delivering for the minimum time: resets the backoff and slow mode and ends the `start_failed` episode. */
  private markStable(): void {
    const { account, store } = this.opts;
    this.backoffAttempt = 0;
    this.slowMode = false;
    this.startFailures = [];
    if (store.noticeGiven(account, "start_failed")) store.clearNotice(account, "start_failed");
  }
}

/** State of one start of the child. */
interface RunState {
  startedAt: number;
  /** A line was dropped since the last delivered batch. */
  dirty: boolean;
  sawCursor: boolean;
  discard: boolean;
  killedFor: KillReason | null;
  batch: TeamsInboundEvent[];
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}
