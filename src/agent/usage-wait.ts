/**
 * Waits out a usage limit that blocks EVERY account of the queue. The owner's request is parked (an inbox row
 * `skipped_stale` with reason `usage_wait`, so it survives a daemon restart and the existing late-recovery path can
 * read it back) and this component brings it back: a single timer aimed at the earliest return the queue reports
 * (`LimitVerdict.retryAt`); when it fires and an account is free it runs ONE recovery turn with the parked ids and
 * tells the owner. `poke()` lets anything that learns earlier that an account is free (an account consultant, a
 * resume) wake it before the timer.
 *
 * No polling loop: there is one timer at most. When the limit is still there it is re-aimed at the new `retryAt`
 * (never later than `USAGE_WAIT_MAX_DELAY_MS`, as a safety net). The wait ends by itself when the messages pass the
 * inbox validity (`assistant.inbox.messageTtlHours`): they are not run, only kept and listed.
 */
import type { Clock, InboxRow, InboxStatus } from "../core/agent-ports.js";
import { t } from "../i18n/index.js";
import type { LimitVerdict } from "./limits.js";

/** What the pipeline needs from the resumer. */
export interface UsageWaitPort {
  /** Parks the ids (rows already marked `skipped_stale`/`usage_wait`) and aims the timer at `retryAt`. */
  park(ids: readonly string[], retryAt?: number): void;
  /** Re-evaluates now (an account may be free, or the assistant was resumed). */
  poke(): void;
}

/** Safety net: the limit is re-checked at least this often while something waits. */
export const USAGE_WAIT_MAX_DELAY_MS = 60 * 60 * 1000;
/** Re-check delay when the queue gives no time (budget or hourly rate block, unknown reset). */
export const USAGE_WAIT_FALLBACK_DELAY_MS = 5 * 60 * 1000;
/** With an account manager to ask, how often a parked request looks again (a local command, no tokens). */
export const USAGE_WAIT_ADVICE_INTERVAL_MS = 2 * 60 * 1000;
/** Re-check delay while WhatsApp is not connected yet (the self chat is unknown). */
export const USAGE_WAIT_NOT_READY_DELAY_MS = 30 * 1000;
const USAGE_WAIT_MIN_DELAY_MS = 1000;
const LOOKUP_ROWS = 200;
const HOUR_MS = 60 * 60 * 1000;

export interface UsageWaitDeps {
  clock: Clock;
  logger: {
    info?(obj: object, msg: string): void;
    warn(obj: object, msg: string): void;
    error(obj: object, msg: string): void;
  };
  selfJid(): string | null;
  /** Validity of a parked message (`assistant.inbox.messageTtlHours`), in ms. */
  messageTtlMs(): number;
  limiter: { check(): LimitVerdict };
  /**
   * Asks the account manager for fresh usage (cached, never throws). Without it the wait only follows the times the
   * limiter reports; with it, an account the manager sees free (a swap, a reset it measured) wakes the wait early.
   */
  refreshAdvice?(): Promise<void>;
  /** With `refreshAdvice`, how often the wait looks again while something is parked (default 2 minutes). */
  adviceIntervalMs?: number;
  pipeline(): {
    isPaused(): boolean;
    recoverLate(request: { ids: readonly string[] }): Promise<{ ran: number }>;
  } | null;
  inbox: {
    get(chatJid: string, messageId: string): InboxRow | null;
    latestByStatus(statuses: readonly InboxStatus[], limit: number): InboxRow[];
    setStatus(messageId: string, status: InboxStatus, patch?: Partial<InboxRow>): void;
  };
  /** Notice to the owner (through the notice queue that retries). */
  announce(text: string): Promise<void>;
}

export class UsageWaitResumer implements UsageWaitPort {
  private readonly waiting = new Set<string>();
  private cancelTimer: (() => void) | null = null;
  private armedAt: number | null = null;
  private running: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(private readonly deps: UsageWaitDeps) {}

  /** Parked messages not yet resumed. */
  get count(): number {
    return this.waiting.size;
  }

  /** Boot: picks up the rows parked before the restart and aims the timer at once. */
  start(): void {
    const now = this.deps.clock.now();
    const ttl = this.deps.messageTtlMs();
    for (const row of this.deps.inbox.latestByStatus(["skipped_stale"], LOOKUP_ROWS)) {
      if (row.reason !== "usage_wait" || row.source !== "phone") continue;
      if (now - row.msgTimestamp <= ttl) this.waiting.add(row.messageId);
    }
    if (this.waiting.size > 0) this.aim(now);
  }

  park(ids: readonly string[], retryAt?: number): void {
    if (this.stopped || ids.length === 0) return;
    for (const id of ids) this.waiting.add(id);
    this.aim(retryAt);
  }

  poke(): void {
    if (this.stopped || this.waiting.size === 0) return;
    this.enqueueCheck();
  }

  stop(): void {
    this.stopped = true;
    this.cancelTimer?.();
    this.cancelTimer = null;
    this.armedAt = null;
  }

  /** Waits for the check in progress (tests and shutdown). */
  async flush(): Promise<void> {
    await this.running;
  }

  /** Keeps ONE timer, aimed at the earliest moment asked for. */
  private aim(retryAt?: number): void {
    if (this.stopped) return;
    const now = this.deps.clock.now();
    const asked =
      retryAt === undefined
        ? USAGE_WAIT_FALLBACK_DELAY_MS
        : Math.min(Math.max(retryAt - now, USAGE_WAIT_MIN_DELAY_MS), USAGE_WAIT_MAX_DELAY_MS);
    const delay = this.deps.refreshAdvice
      ? Math.min(asked, this.deps.adviceIntervalMs ?? USAGE_WAIT_ADVICE_INTERVAL_MS)
      : asked;
    const target = now + delay;
    if (this.cancelTimer !== null && this.armedAt !== null && this.armedAt <= target) return;
    this.cancelTimer?.();
    this.armedAt = target;
    this.cancelTimer = this.deps.clock.setTimer(() => {
      this.cancelTimer = null;
      this.armedAt = null;
      this.enqueueCheck();
    }, delay);
  }

  private enqueueCheck(): void {
    this.running = this.running
      .then(() => this.check())
      .catch((error) => {
        this.deps.logger.error(
          { err: error instanceof Error ? error.message : String(error) },
          "usage wait check failed",
        );
        if (this.waiting.size > 0) this.aim();
      });
  }

  private async check(): Promise<void> {
    if (this.stopped || this.waiting.size === 0) return;
    const pipeline = this.deps.pipeline();
    if (pipeline === null) return;
    // Paused: nothing resumes and the messages stay parked; `resume` pokes this component.
    if (pipeline.isPaused()) return;
    const self = this.deps.selfJid();
    if (self === null) {
      this.aim(this.deps.clock.now() + USAGE_WAIT_NOT_READY_DELAY_MS);
      return;
    }
    await this.dropSettled(self);
    if (this.waiting.size === 0) return;
    await this.deps.refreshAdvice?.().catch(() => undefined);
    const verdict = this.deps.limiter.check();
    if (!verdict.ok) {
      this.aim(verdict.retryAt);
      return;
    }
    // Taken out before the turn: a second check never runs the same message again.
    const ids = [...this.waiting];
    this.waiting.clear();
    await this.deps.announce(
      t("agentRuntime.usageWait.available", {
        what:
          ids.length === 1
            ? t("agentRuntime.usageWait.theRequest")
            : t("agentRuntime.usageWait.theRequests", { count: ids.length }),
      }),
    );
    try {
      await pipeline.recoverLate({ ids });
    } catch (error) {
      this.deps.logger.error(
        { err: error instanceof Error ? error.message : String(error) },
        "usage wait resume failed",
      );
      for (const id of ids) this.waiting.add(id);
      this.aim();
    }
  }

  /**
   * Forgets what is no longer waiting (handled by someone else, discarded) and ends the wait of what passed the
   * validity: that stays stored as an ordinary late message and is not run.
   */
  private async dropSettled(self: string): Promise<void> {
    const now = this.deps.clock.now();
    const ttl = this.deps.messageTtlMs();
    let expired = 0;
    for (const id of [...this.waiting]) {
      const row = this.deps.inbox.get(self, id);
      if (row === null || row.status !== "skipped_stale" || row.reason !== "usage_wait") {
        this.waiting.delete(id);
        continue;
      }
      if (now - row.msgTimestamp > ttl) {
        this.deps.inbox.setStatus(id, "skipped_stale", { reason: "stale" });
        this.waiting.delete(id);
        expired += 1;
      }
    }
    if (expired > 0) {
      await this.deps.announce(
        t("agentRuntime.usageWait.expired", {
          count: expired,
          hours: Math.round(this.deps.messageTtlMs() / HOUR_MS),
        }),
      );
    }
  }
}
