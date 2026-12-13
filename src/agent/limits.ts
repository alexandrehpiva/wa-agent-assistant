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
import { t } from "../i18n/index.js";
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
  /** Called after each run ends, with its outcome recorded (the informational usage alerts look at the counts then). */
  onRunEnded?: () => void;
}

/**
 * Limit notices to the owner, with local time: they say what stopped, when it comes back and how to unblock it
 * sooner, instead of a technical text.
 */
export function usageLimitNotice(resetsAt: number | null, now: number): string {
  return resetsAt === null
    ? t("agentRuntime.limits.usageLimitNoTime")
    : t("agentRuntime.limits.usageLimitUntil", { time: formatLocal(resetsAt, now) });
}

/**
 * Notice when the owner's request was kept because every account is at its limit: says what is true (the request is
 * stored and the assistant resumes it by itself and tells the owner), with the expected time when there is one.
 */
export function usageWaitNotice(retryAt: number | undefined, now: number): string {
  const when =
    retryAt === undefined ? "" : t("agentRuntime.limits.usageWaitWhen", { time: formatLocal(retryAt, now) });
  return t("agentRuntime.limits.usageWait", { when });
}

function skipWords(skip: BackendSkip, now: number): string {
  if (skip.reason === "needs_login") {
    return skip.provider
      ? t("agentRuntime.limits.skipNeedsLoginProvider", {
          backend: skip.backendId,
          provider: skip.provider.name,
          loginHint: skip.provider.loginHint,
        })
      : t("agentRuntime.limits.skipNeedsLoginMac", { backend: skip.backendId });
  }
  if (skip.reason === "unavailable") {
    return skip.provider
      ? t("agentRuntime.limits.skipUnavailableProvider", {
          backend: skip.backendId,
          provider: skip.provider.name,
        })
      : t("agentRuntime.limits.skipUnavailable", { backend: skip.backendId });
  }
  return skip.until === null
    ? t("agentRuntime.limits.skipPlanLimit", { backend: skip.backendId })
    : t("agentRuntime.limits.skipPlanLimitUntil", {
        backend: skip.backendId,
        time: formatLocal(skip.until, now),
      });
}

/** Notice to the owner that the conversation was answered by another account of the queue (or went back to the previous one). */
export function backendSwitchNotice(
  answeredBy: string,
  change: BackendSwitch,
  restarted: boolean,
  now: number,
): string {
  const restart = restarted ? ` ${t("agentRuntime.limits.restartedNote")}` : "";
  if (change.reason === "skipped") {
    const reasons = change.skipped.map((skip) => skipWords(skip, now)).join("; ");
    return t("agentRuntime.limits.switchSkipped", { answeredBy, reasons, restart });
  }
  const before =
    change.fromId === null ? "" : ` ${t("agentRuntime.limits.switchSoFar", { from: change.fromId })}`;
  if (change.reason === "returned")
    return t("agentRuntime.limits.switchReturned", { answeredBy, before, restart });
  const gone =
    change.fromId === null
      ? t("agentRuntime.limits.switchPreviousGone")
      : t("agentRuntime.limits.switchAccountGone", { from: change.fromId });
  return t("agentRuntime.limits.switchGone", { answeredBy, gone, restart });
}

export function budgetNotice(spentUsd: number, capUsd: number): string {
  return t("agentRuntime.limits.budget", { spent: spentUsd.toFixed(2), cap: capUsd.toFixed(2) });
}

export function rateNotice(runsPerHour: number): string {
  return t("agentRuntime.limits.rate", { runs: runsPerHour });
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
    this.deps.onRunEnded?.();
  }

  /** Counts a failure; `tripped` = the circuit breaker was reached (the caller pauses and warns). */
  recordFailure(): { failures: number; tripped: boolean } {
    const failures = this.deps.state.get().consecutiveFailures + 1;
    this.deps.state.patch({ consecutiveFailures: failures });
    this.deps.onRunEnded?.();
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
