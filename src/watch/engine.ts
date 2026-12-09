/**
 * Watch engine: decides WITHOUT A MODEL when to call the owner. For each watched chat it keeps the open burst
 * (first and last received message); the burst is due when the chat has been silent for `debounce` AND
 * `ownerGrace` has passed since the first message. A message from the owner in the chat (sent from their
 * phone, `fromMe`) closes the burst without a notice. Outside the watch's active window the burst waits; one
 * action per burst, never repeated (`UNIQUE` in the database); own limit per hour and per day; whatever came
 * due while the daemon was down becomes ONE summary.
 *
 * Two sources, same serial queue (like the `InboxWatcher`): live events and a `seq` cursor sweep at startup,
 * which covers the time the daemon was down.
 *
 * Triggers: `keyword` (the burst only opens on a keyword), `unanswered` (due N minutes after the first
 * unanswered message, once per message) and `schedule` (summary at a cron time, via the shared scheduler in
 * `core/schedule`); a group in `mentions` mode only opens a burst on a mention of the owner or a reply to one
 * of their messages; a group in `all` mode has a minimum interval between notices (the rest accumulates in the
 * burst).
 */
import type { Clock, InboundEvent, InboundListener } from "../core/agent-ports.js";
import type { NewMessagesInput, NewMessagesResult } from "../core/api.js";
import { DueTimer, nextCronTime, parseCron } from "../core/schedule.js";
import type { Message } from "../core/types.js";
import { keywordHit, mentionsOwner, type OwnerIdentity } from "./match.js";
import type { SqliteWatchStore } from "./store.js";
import { type TeamsEventBatch, type TeamsInboundEvent, teamsChatRef } from "./teams/contract.js";
import { limitNotice, pausedByFailuresNotice, staleSummary } from "./text.js";
import type { ChatBurst, FireOutcome, WatchJob, WatchTarget } from "./types.js";
import { inWindow, nextWindowStart } from "./window.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const CATCH_UP_PAGE = 200;
const CATCH_UP_MAX_PAGES = 50;
const IGNORED_KINDS: ReadonlySet<Message["kind"]> = new Set(["reaction", "system"]);

export interface WatchEngineOptions {
  /** A burst whose last message is older than this goes to the summary instead of an action when it comes due. */
  staleAfterMs: number;
  /** Upper bound of a timer (the engine re-evaluates at least at this cadence). */
  maxTimerMs: number;
  /** Consecutive failures that pause the watch. */
  failuresToPause: number;
}

export const DEFAULT_ENGINE_OPTIONS: WatchEngineOptions = {
  staleAfterMs: 2 * HOUR_MS,
  maxTimerMs: 60_000,
  failuresToPause: 3,
};

/**
 * Can a Teams message open a burst? A person always; group, meeting and channel by the target's mode (`mentions`
 * uses the event's `mentionsSelf`). `keyword` needs the text, which the engine never receives: the validator
 * rejects that combination, and here it opens nothing.
 */
function teamsOpens(job: WatchJob, target: WatchTarget, event: TeamsInboundEvent): boolean {
  if (job.trigger === "keyword") return false;
  if (target.kind !== "group" || target.groupMode === "all") return true;
  return event.mentionsSelf;
}

export interface WatchActionResult {
  outcome: Extract<FireOutcome, "notified" | "suggested" | "suggest_fallback" | "summarized" | "failed">;
  runId: string | null;
}

/** The messages received in a chat within a time window (scheduled summary); `null` when there were none. */
export interface DigestRange {
  firstSeq: number;
  lastSeq: number;
  count: number;
  firstAt: number;
  lastAt: number;
}

export interface WatchEngineDeps {
  store: SqliteWatchStore;
  clock: Clock;
  host: {
    onInbound(listener: InboundListener): () => void;
    getNewMessages(input?: NewMessagesInput): Promise<NewMessagesResult>;
    selfJid(): string | null;
  };
  /** Who the owner is, to recognize a mention in a group (numbers and names). */
  owner(): OwnerIdentity;
  /** Is the quoted message the owner's? (a reply to one of their messages in a group) */
  isOwnMessage(chatJid: string, messageId: string): Promise<boolean>;
  /** Messages received in the chat in `(since, until]`, for the scheduled summary. */
  digestRange(chatJid: string, since: number, until: number): Promise<DigestRange | null>;
  /** The watch action for a due burst (fixed notice, suggestion or summary). */
  act(input: { job: WatchJob; target: WatchTarget; burst: ChatBurst }): Promise<WatchActionResult>;
  /** Fixed daemon text to the owner (summary, limit, pause). */
  say(text: string): Promise<void>;
  /** Assistant paused (`/pause`, `wa agent pause`, PAUSE file): the watch stops with it. */
  isPaused(): boolean;
  logger: {
    debug(obj: object | string, msg?: string): void;
    warn(obj: object | string, msg?: string): void;
    error(obj: object | string, msg?: string): void;
  };
  options?: Partial<WatchEngineOptions>;
}

export class WatchEngine {
  private readonly options: WatchEngineOptions;
  private chain: Promise<void> = Promise.resolve();
  private unsubscribe: (() => void) | null = null;
  private readonly timer: DueTimer;
  private caughtUp = false;
  private stopped = false;

  constructor(private readonly deps: WatchEngineDeps) {
    this.options = { ...DEFAULT_ENGINE_OPTIONS, ...deps.options };
    this.timer = new DueTimer(deps.clock, this.options.maxTimerMs, () => {
      void this.run(() => this.tick());
    });
  }

  /** Subscribes to events, closes actions a crashed daemon left half done, catches up and arms the timer. */
  async start(): Promise<void> {
    this.stopped = false;
    for (const fire of this.deps.store.pendingFires()) this.deps.store.finishFire(fire.id, "failed");
    const listener: InboundListener = (event) => this.onEvent(event);
    this.unsubscribe = this.deps.host.onInbound(listener);
    await this.run(() => this.catchUp());
    await this.run(() => this.tick());
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.timer.disarm();
  }

  /** Waits for the internal queue to drain (tests and shutdown). */
  async flush(): Promise<void> {
    for (;;) {
      const current = this.chain;
      await current;
      if (current === this.chain) return;
    }
  }

  /** Re-evaluates now (tests, and after creating or resuming a watch). */
  poke(): Promise<void> {
    return this.run(() => this.tick());
  }

  private onEvent(event: InboundEvent): void {
    if (this.stopped) return;
    void this.run(async () => {
      if (!this.caughtUp) await this.catchUp();
      const now = this.deps.clock.now();
      // Sync batch with an old message (re-link): does not open a burst.
      if (event.history && now - event.message.timestamp > this.options.staleAfterMs) return;
      await this.apply(event.message);
      if (this.caughtUp) this.deps.store.setCursor(event.message.seq);
      this.rearm();
    });
  }

  /**
   * A batch of Teams events, on the same serial queue as the WhatsApp events. Resolves when the whole batch was
   * stored (bursts, outcomes and cursor in one transaction); rejects if any step failed, in which case nothing
   * was stored and the reader asks for the same cursor again. The engine never sees the message text.
   */
  ingestTeamsBatch(batch: TeamsEventBatch): Promise<void> {
    let failure: { error: unknown } | null = null;
    const done = this.run(() => {
      try {
        this.applyTeamsBatch(batch);
      } catch (error) {
        failure = { error };
        throw error;
      }
      this.rearm();
    });
    return done.then(() => {
      if (failure) throw (failure as { error: unknown }).error;
    });
  }

  private applyTeamsBatch(batch: TeamsEventBatch): void {
    const now = this.deps.clock.now();
    const ordered = [...batch.events].sort((a, b) => a.occurredAt - b.occurredAt);
    this.deps.store.applyTeamsBatch({
      account: batch.account,
      cursor: batch.cursor,
      now,
      events: ordered,
      apply: (event, seq) => {
        // Already seen, or an edit/removal: only the id is recorded.
        if (seq === null || event.kind !== "message.created") return;
        // Batch with a gap (the reader warns about it): does not open a burst, but the owner replying still closes it.
        this.applyTeamsMessage(event, seq, batch.account, batch.gap);
      },
    });
  }

  /** A new Teams message: same burst arithmetic as WhatsApp, with the local `seq` and `occurredAt`. */
  private applyTeamsMessage(event: TeamsInboundEvent, seq: number, account: string, gap: boolean): void {
    let chatJid: string;
    try {
      if (event.account !== account) throw new Error("event account differs from the batch account");
      chatJid = teamsChatRef(event.account, event.chatId);
    } catch (error) {
      this.deps.logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        "teams event skipped",
      );
      return;
    }
    const { store } = this.deps;
    for (const { job, target } of store.activeJobsForChat(chatJid)) {
      if (job.trigger === "schedule") continue;
      const open = store.burst(job.id, chatJid);
      if (event.fromSelf) {
        if (open && event.occurredAt >= open.firstAt) {
          store.claimFire({
            jobId: job.id,
            chatJid,
            fromSeq: open.firstSeq,
            toSeq: open.lastSeq,
            outcome: "skipped_owner_replied",
            at: this.deps.clock.now(),
          });
          store.clearBurst(job.id, chatJid);
        }
        continue;
      }
      if (gap) continue;
      if (open && seq <= open.lastSeq) continue;
      if (!open && !teamsOpens(job, target, event)) continue;
      const burst: ChatBurst = open
        ? {
            ...open,
            lastSeq: seq,
            lastAt: Math.max(open.lastAt, event.occurredAt),
            count: open.count + 1,
          }
        : {
            jobId: job.id,
            chatJid,
            firstSeq: seq,
            lastSeq: seq,
            firstAt: event.occurredAt,
            lastAt: event.occurredAt,
            count: 1,
            dueAt: 0,
            deferred: false,
          };
      burst.dueAt = this.dueAt(job, target, burst);
      store.saveBurst(burst);
    }
  }

  private run(task: () => Promise<void> | void): Promise<void> {
    this.chain = this.chain
      .then(task)
      .catch((error) =>
        this.deps.logger.error(
          { err: error instanceof Error ? error.message : String(error) },
          "watch engine failed",
        ),
      );
    return this.chain;
  }

  private async catchUp(): Promise<void> {
    const self = this.deps.host.selfJid();
    if (self === null) return;
    const { store } = this.deps;
    if (store.cursor() === 0) {
      // First activation: nothing from the past becomes a burst.
      const latest = await this.deps.host.getNewMessages();
      store.setCursor(latest.cursor);
      this.caughtUp = true;
      return;
    }
    for (let page = 0; page < CATCH_UP_MAX_PAGES; page++) {
      const before = store.cursor();
      const result = await this.deps.host.getNewMessages({
        sinceSeq: before,
        includeFromMe: true,
        limit: CATCH_UP_PAGE,
      });
      for (const message of result.items) await this.apply(message);
      store.setCursor(result.cursor);
      if (result.items.length < CATCH_UP_PAGE || store.cursor() === before) break;
    }
    this.caughtUp = true;
  }

  /** A message from any chat: only chats watched by an active job change anything. */
  private async apply(message: Message): Promise<void> {
    const self = this.deps.host.selfJid();
    if (self !== null && message.chatJid === self) return;
    // Reactions and system notices do not call for a reply (nor count as an owner reply).
    if (IGNORED_KINDS.has(message.kind)) return;
    const { store } = this.deps;
    for (const { job, target } of store.activeJobsForChat(message.chatJid)) {
      if (job.trigger === "schedule") continue;
      const open = store.burst(job.id, message.chatJid);
      if (message.fromMe) {
        // The owner replied: the burst closes without a notice (one row records the outcome).
        if (open && message.timestamp >= open.firstAt) {
          store.claimFire({
            jobId: job.id,
            chatJid: message.chatJid,
            fromSeq: open.firstSeq,
            toSeq: open.lastSeq,
            outcome: "skipped_owner_replied",
            at: this.deps.clock.now(),
          });
          store.clearBurst(job.id, message.chatJid);
        }
        continue;
      }
      if (open && message.seq <= open.lastSeq) continue;
      // An open burst gathers any message; opening depends on the trigger and the group filter.
      if (!open && !(await this.opens(job, target, message))) continue;
      const burst: ChatBurst = open
        ? {
            ...open,
            lastSeq: message.seq,
            lastAt: Math.max(open.lastAt, message.timestamp),
            count: open.count + 1,
          }
        : {
            jobId: job.id,
            chatJid: message.chatJid,
            firstSeq: message.seq,
            lastSeq: message.seq,
            firstAt: message.timestamp,
            lastAt: message.timestamp,
            count: 1,
            dueAt: 0,
            deferred: false,
          };
      burst.dueAt = this.dueAt(job, target, burst);
      store.saveBurst(burst);
    }
  }

  /** Can the message open a burst? The keyword rules for `keyword`; otherwise, the group filter. */
  private async opens(job: WatchJob, target: WatchTarget, message: Message): Promise<boolean> {
    if (job.trigger === "keyword") return keywordHit(message.text, job.triggerConfig.keywords) !== null;
    if (target.kind !== "group" || target.groupMode === "all") return true;
    const owner = this.deps.owner();
    const identity = { ids: owner.ids, names: [...owner.names, ...job.triggerConfig.mentionNames] };
    if (mentionsOwner(message.text, identity)) return true;
    if (!message.quotedMessageId) return false;
    return this.deps.isOwnMessage(message.chatJid, message.quotedMessageId).catch(() => false);
  }

  /** Due time by the rule alone, without active window or group interval (basis of "too old"). */
  private ruleDue(job: WatchJob, burst: ChatBurst): number {
    if (job.trigger === "unanswered") return burst.firstAt + job.triggerConfig.afterSec * 1000;
    return Math.max(burst.lastAt + job.debounceSec * 1000, burst.firstAt + job.ownerGraceSec * 1000);
  }

  /** Effective due time: the rule and, in a busy group (`all`), the minimum interval since the last notice. */
  private dueAt(job: WatchJob, target: WatchTarget, burst: ChatBurst): number {
    const due = this.ruleDue(job, burst);
    const cooldown = job.triggerConfig.groupCooldownSec * 1000;
    if (target.kind !== "group" || target.groupMode !== "all" || cooldown <= 0) return due;
    const last = this.deps.store.lastCallAt(job.id, target.chatJid);
    return last === null ? due : Math.max(due, last + cooldown);
  }

  private rearm(): void {
    if (this.stopped) return;
    this.timer.arm(this.deps.store.nextDueAt());
  }

  private async tick(): Promise<void> {
    const { store } = this.deps;
    const now = this.deps.clock.now();
    await this.tickSchedules(now);
    const stale: { job: WatchJob; target: WatchTarget; burst: ChatBurst }[] = [];
    const outside: { job: WatchJob; target: WatchTarget; burst: ChatBurst }[] = [];
    for (const burst of store.dueBursts(now)) {
      if (this.stopped) break;
      const job = store.getJob(burst.jobId);
      const target = job ? store.target(job.id, burst.chatJid) : null;
      if (job?.state !== "active" || !target) {
        store.clearBurst(burst.jobId, burst.chatJid);
        continue;
      }
      const claim = (outcome: FireOutcome) =>
        store.claimFire({
          jobId: job.id,
          chatJid: burst.chatJid,
          fromSeq: burst.firstSeq,
          toSeq: burst.lastSeq,
          outcome,
          at: now,
        });
      if (this.deps.isPaused()) {
        claim("skipped_paused");
        store.clearBurst(job.id, burst.chatJid);
        continue;
      }
      if (!inWindow(job.activeWindow, now)) {
        store.saveBurst({ ...burst, dueAt: nextWindowStart(job.activeWindow, now), deferred: true });
        continue;
      }
      // Too old to suggest: goes into a single summary (daemon was down, or the night outside the active window).
      if (now - this.ruleDue(job, burst) > this.options.staleAfterMs) {
        if (claim("stale_on_boot") !== null) (burst.deferred ? outside : stale).push({ job, target, burst });
        store.clearBurst(job.id, burst.chatJid);
        continue;
      }
      // Busy group: another notice for the same group went out recently; the burst keeps gathering until the interval passes.
      const due = this.dueAt(job, target, burst);
      if (due > now) {
        store.saveBurst({ ...burst, dueAt: due });
        continue;
      }
      if (await this.overLimit(job, now, () => claim("skipped_limit"))) {
        store.clearBurst(job.id, burst.chatJid);
        continue;
      }
      const fireId = claim("pending");
      store.clearBurst(job.id, burst.chatJid);
      if (fireId === null) continue;
      await this.fire(job, target, burst, fireId);
    }
    if (stale.length > 0) await this.say(staleSummary(stale, now, "offline"));
    if (outside.length > 0) await this.say(staleSummary(outside, now, "outside_window"));
    this.rearm();
  }

  /** Per-hour and per-day limit: records the outcome and warns once per hour. */
  private async overLimit(job: WatchJob, now: number, claimSkip: () => string | null): Promise<boolean> {
    const { store } = this.deps;
    const perHour = store.countCalls(job.id, now - HOUR_MS) >= job.maxPerHour;
    if (!perHour && store.countCalls(job.id, now - DAY_MS) < job.maxPerDay) return false;
    if (claimSkip() !== null && store.countOutcome(job.id, "skipped_limit", now - HOUR_MS) === 1) {
      await this.say(limitNotice(job, perHour));
    }
    return true;
  }

  /**
   * Scheduled summaries. Each `schedule` watch has a row in `watch_schedule` with the next instant. When due,
   * it atomically reserves the next one (nothing runs twice); when overdue by more than the recovery window
   * (daemon down), it skips without running and the next summary covers the whole period, because `last_at`
   * does not advance.
   */
  private async tickSchedules(now: number): Promise<void> {
    const { store } = this.deps;
    for (const job of store.listJobs()) {
      if (job.state !== "active" || job.trigger !== "schedule") continue;
      const row = store.schedule(job.id);
      if (!row) store.initSchedule(job.id, this.nextScheduled(job, now), now);
      else if (row.nextAt === null) store.setScheduleNext(job.id, this.nextScheduled(job, now));
    }
    for (const due of store.dueSchedules(now)) {
      if (this.stopped) return;
      const job = store.getJob(due.jobId);
      if (job?.trigger !== "schedule") continue;
      const missed = now - due.nextAt > this.options.staleAfterMs;
      const skip = missed || this.deps.isPaused();
      if (!store.claimSchedule(job.id, due.nextAt, this.nextScheduled(job, now), skip ? null : due.nextAt))
        continue;
      if (skip) {
        this.deps.logger.debug({ job: job.id, missed }, "watch schedule skipped");
        continue;
      }
      const since = due.lastAt ?? due.nextAt - DAY_MS;
      for (const target of store.targets(job.id)) {
        const range = await this.deps.digestRange(target.chatJid, since, due.nextAt).catch(() => null);
        if (!range) continue;
        const claim = (outcome: FireOutcome) =>
          store.claimFire({
            jobId: job.id,
            chatJid: target.chatJid,
            fromSeq: range.firstSeq,
            toSeq: range.lastSeq,
            outcome,
            at: now,
          });
        if (await this.overLimit(job, now, () => claim("skipped_limit"))) continue;
        const fireId = claim("pending");
        if (fireId === null) continue;
        await this.fire(
          job,
          target,
          { jobId: job.id, chatJid: target.chatJid, ...range, dueAt: due.nextAt, deferred: false },
          fireId,
        );
      }
    }
  }

  private nextScheduled(job: WatchJob, now: number): number | null {
    if (!job.triggerConfig.cron) return null;
    try {
      return nextCronTime(parseCron(job.triggerConfig.cron), now, job.triggerConfig.timeZone ?? undefined);
    } catch {
      return null;
    }
  }

  private async fire(job: WatchJob, target: WatchTarget, burst: ChatBurst, fireId: string): Promise<void> {
    const { store } = this.deps;
    let result: WatchActionResult;
    try {
      result = await this.deps.act({ job, target, burst });
    } catch (error) {
      this.deps.logger.error(
        { err: error instanceof Error ? error.message : String(error), job: job.id },
        "watch action failed",
      );
      result = { outcome: "failed", runId: null };
    }
    store.finishFire(fireId, result.outcome, result.runId);
    if (result.outcome !== "failed") {
      store.recordSuccess(job.id);
      return;
    }
    const failures = store.recordFailure(job.id);
    if (failures >= this.options.failuresToPause) {
      store.setState(job.id, "paused", "failures", this.deps.clock.now());
      await this.say(pausedByFailuresNotice(job, failures));
    }
  }

  private async say(text: string): Promise<void> {
    try {
      await this.deps.say(text);
    } catch (error) {
      this.deps.logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        "watch notice failed",
      );
    }
  }
}
