/**
 * Assistant limits and circuit breaker: runs per hour, daily budget (sum of the run costs in the last 24 h), block
 * until the plan resets (per account: it only blocks when every account in the queue is at its limit) and
 * consecutive failures. Also the limiter for replies to the self chat (`SelfSendLimiter`), exempt from the
 * third-party limit.
 */
import type {
  AgentStore,
  BackendSkip,
  BackendSwitch,
  Clock,
  QueueTaskClass,
  SelfSendLimiter,
} from "../core/agent-ports.js";
import { WaError } from "../core/types.js";
import type { ClassBlock } from "./backends/queue.js";
import { formatLocal } from "./daemon-state.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MINUTE_MS = 60 * 1000;

export interface LimitsConfig {
  runsPerHour: number;
  /** null = no daily cap (subscription usage). */
  dailyBudgetUsd: number | null;
  circuitBreakerFailures: number;
}

export type LimitVerdict =
  | { ok: true }
  | { ok: false; reason: "rate_limited" | "budget" | "blocked"; message: string; retryAt?: number };

type RunsView = Pick<AgentStore["runs"], "list"> & {
  countSince(since: number): number;
  costSince(since: number): number;
};

export interface RunLimiterDeps {
  config: () => LimitsConfig;
  runs: RunsView;
  state: AgentStore["state"];
  /** No account of the class can run now (`null` = one is free). */
  backends: { classBlock(taskClass: QueueTaskClass): ClassBlock | null };
  clock: Clock;
}

/**
 * Limit notices to the owner, with local time: they say what stopped, when it comes back and how to unblock it
 * sooner, instead of a technical text.
 */
export function usageLimitNotice(resetsAt: number | null, now: number): string {
  return resetsAt === null
    ? "I hit the usage limit of the Claude plan and stopped for now. Try again shortly."
    : `I hit the usage limit of the Claude plan. I will come back on my own at ${formatLocal(resetsAt, now)}; until then I cannot run.`;
}

/**
 * Notice when the owner's request was kept because every account is at its limit: says what is true (the request is
 * stored and the assistant resumes it by itself and tells the owner), with the expected time when there is one.
 */
export function usageWaitNotice(retryAt: number | undefined, now: number): string {
  const when =
    retryAt === undefined ? "" : ` (the earliest I expect one back is ${formatLocal(retryAt, now)})`;
  return `Every Claude account I can use is at its usage limit, so I did not run your request. I kept it and I will resume it on my own as soon as an account comes back${when}; I will tell you here when I do.`;
}

function skipWords(skip: BackendSkip, now: number): string {
  if (skip.reason === "needs_login") {
    return skip.provider
      ? `the backend ${skip.backendId} is not logged in to ${skip.provider.name} (${skip.provider.loginHint})`
      : `the account ${skip.backendId} is not logged in on the Mac`;
  }
  if (skip.reason === "unavailable") {
    const provider = skip.provider ? ` (${skip.provider.name})` : "";
    return `the backend ${skip.backendId}${provider} did not respond (error or unavailable)`;
  }
  return skip.until === null
    ? `the account ${skip.backendId} hit its plan usage limit`
    : `the account ${skip.backendId} hit its plan usage limit and comes back at ${formatLocal(skip.until, now)}`;
}

/** Notice to the owner that the conversation was answered by another account of the queue (or went back to the previous one). */
export function backendSwitchNotice(
  answeredBy: string,
  change: BackendSwitch,
  restarted: boolean,
  now: number,
): string {
  const restart = restarted
    ? " Since the conversation was on the other account, I started a new conversation with the recent history."
    : "";
  if (change.reason === "skipped") {
    const reasons = change.skipped.map((skip) => skipWords(skip, now)).join("; ");
    return `This reply came from the account ${answeredBy}: ${reasons}.${restart}`;
  }
  const before = change.fromId === null ? "" : ` (so far the account answering was ${change.fromId})`;
  if (change.reason === "returned")
    return `I am answering from the account ${answeredBy} again${before}.${restart}`;
  const gone =
    change.fromId === null
      ? "the previous account is no longer in the queue"
      : `the account ${change.fromId}, which answered before, is no longer in the queue for these requests`;
  return `This reply came from the account ${answeredBy}: ${gone}.${restart}`;
}

export function budgetNotice(spentUsd: number, capUsd: number): string {
  return `I reached the assistant's daily cost cap (US$ ${spentUsd.toFixed(2)} of US$ ${capUsd.toFixed(2)} in the last 24 h) and stopped running. I will come back on my own when the spend of the last 24 h drops below the cap. To raise or remove the cap, change assistant.limits.dailyBudgetUsd on the Mac (removing it asks for the authenticator code).`;
}

export function rateNotice(runsPerHour: number): string {
  return `I already ran ${runsPerHour} requests in the last hour, the configured maximum (assistant.limits.runsPerHour). I will answer again as soon as the oldest leaves that one-hour window.`;
}

export class RunLimiter {
  constructor(private readonly deps: RunLimiterDeps) {}

  /** May a run of the class start now? Order: plan block on all accounts, budget, rate. */
  check(taskClass: QueueTaskClass = "assistant-turn"): LimitVerdict {
    const now = this.deps.clock.now();
    const config = this.deps.config();
    const block = this.deps.backends.classBlock(taskClass);
    if (block !== null) {
      return {
        ok: false,
        reason: "blocked",
        retryAt: block.retryAt,
        message: usageLimitNotice(block.usageResetAt, now),
      };
    }
    const spent = this.deps.runs.costSince(now - DAY_MS);
    if (config.dailyBudgetUsd !== null && spent >= config.dailyBudgetUsd) {
      return {
        ok: false,
        reason: "budget",
        message: budgetNotice(spent, config.dailyBudgetUsd),
      };
    }
    const started = this.deps.runs.countSince(now - HOUR_MS);
    if (started >= config.runsPerHour) {
      return {
        ok: false,
        reason: "rate_limited",
        message: rateNotice(config.runsPerHour),
      };
    }
    return { ok: true };
  }

  /** Spend of the last 24 h and runs of the last hour (for `/status`). */
  usage(): { spentUsd: number; runsLastHour: number } {
    const now = this.deps.clock.now();
    return {
      spentUsd: this.deps.runs.costSince(now - DAY_MS),
      runsLastHour: this.deps.runs.countSince(now - HOUR_MS),
    };
  }

  recordSuccess(): void {
    if (this.deps.state.get().consecutiveFailures !== 0) this.deps.state.patch({ consecutiveFailures: 0 });
  }

  /** Counts a failure; `tripped` = the circuit breaker was reached (the caller pauses and warns). */
  recordFailure(): { failures: number; tripped: boolean } {
    const failures = this.deps.state.get().consecutiveFailures + 1;
    this.deps.state.patch({ consecutiveFailures: failures });
    return { failures, tripped: failures >= this.deps.config().circuitBreakerFailures };
  }
}

/** Sliding window of replies per minute to the self chat; when exceeded, `RATE_LIMITED`. */
export class SelfSendRateLimiter implements SelfSendLimiter {
  private readonly stamps: number[] = [];

  constructor(
    private readonly perMinute: () => number,
    private readonly clock: Clock,
  ) {}

  check(): void {
    const now = this.clock.now();
    while (this.stamps.length > 0 && now - (this.stamps[0] ?? now) >= MINUTE_MS) this.stamps.shift();
    if (this.stamps.length >= this.perMinute()) {
      throw new WaError(
        "RATE_LIMITED",
        "The assistant is replying too fast to the self chat; try again shortly.",
      );
    }
    this.stamps.push(now);
  }
}
