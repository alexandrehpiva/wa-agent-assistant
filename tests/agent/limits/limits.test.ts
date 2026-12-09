import { describe, expect, it } from "vitest";
import { BackendQueue } from "../../../src/agent/backends/index.js";
import { RunLimiter, SelfSendRateLimiter, SqliteAgentStore } from "../../../src/agent/index.js";
import type { BackendBlockReason } from "../../../src/agent/store/agent-store.js";
import { WaError } from "../../../src/core/types.js";
import { accountOf, parseAssistantConfig } from "../../../src/policy/assistant-config-schema.js";
import { FakeClock } from "../../helpers/fake-clock.js";

function fixture(
  limits: { runsPerHour: number; dailyBudgetUsd: number | null; circuitBreakerFailures: number } = {
    runsPerHour: 2,
    dailyBudgetUsd: 1,
    circuitBreakerFailures: 3,
  },
  backends: unknown = undefined,
) {
  const clock = new FakeClock();
  const store = new SqliteAgentStore({ path: ":memory:", clock });
  const specs = parseAssistantConfig({ backends }).backends;
  const queue = new BackendQueue({ specs: () => specs, state: store.backends, clock });
  const limiter = new RunLimiter({
    config: () => limits,
    runs: store.runs,
    state: store.state,
    backends: queue,
    clock,
  });
  const addRun = (id: string, cost: number | null, at = clock.now()) =>
    store.runs.insert({
      runId: id,
      triggerKind: "phone",
      inboxIds: [],
      startedAt: at,
      endedAt: null,
      status: "ok",
      claudeSessionId: null,
      model: null,
      numTurns: null,
      costUsd: cost,
      failure: null,
      tainted: false,
      delegatedSessionId: null,
    });
  /** Blocks queue account `id` the way a previous run would have. */
  const block = (id: string, until: number, reason: BackendBlockReason = "usage_limit") => {
    const spec = specs.find((entry) => entry.id === id);
    if (!spec) throw new Error(`no backend ${id}`);
    store.backends.recordBlock(
      { account: accountOf(spec), backendId: id },
      { reason, until, failure: reason },
    );
  };
  return { clock, store, limiter, addRun, block };
}

describe("RunLimiter", () => {
  it("given runs below every limit, when checked, then it is ok", () => {
    expect(fixture().limiter.check()).toEqual({ ok: true });
  });

  it("given runsPerHour reached, when checked, then it is rate limited until the hour passes", () => {
    const { limiter, addRun, clock } = fixture();
    addRun("a", 0.01);
    addRun("b", 0.01);

    expect(limiter.check()).toMatchObject({ ok: false, reason: "rate_limited" });
    clock.advance(60 * 60 * 1000 + 1);
    expect(limiter.check()).toEqual({ ok: true });
  });

  it("given the daily budget spent, when checked, then it is refused with the amounts and recovers after 24 hours", () => {
    const { limiter, addRun, clock } = fixture();
    addRun("a", 1.2);

    const verdict = limiter.check();

    expect(verdict).toMatchObject({ ok: false, reason: "budget" });
    expect(verdict.ok ? "" : verdict.message).toContain("US$ 1.20 of US$ 1.00");
    clock.advance(24 * 60 * 60 * 1000 + 1);
    expect(limiter.check()).toEqual({ ok: true });
  });

  it("given no daily cap (null), when a lot was spent, then runs are never refused for budget", () => {
    const { limiter, addRun } = fixture({ runsPerHour: 5, dailyBudgetUsd: null, circuitBreakerFailures: 3 });
    addRun("a", 500);

    expect(limiter.check()).toEqual({ ok: true });
  });

  it("given the only account blocked by the usage limit, when checked, then it is blocked with the reset time and the block expires", () => {
    const { limiter, clock, block } = fixture();
    block("claude-1", clock.now() + 1000);

    expect(limiter.check()).toMatchObject({ ok: false, reason: "blocked", retryAt: clock.now() + 1000 });
    clock.advance(1001);
    expect(limiter.check()).toEqual({ ok: true });
  });

  it("given two accounts and only the first blocked, when checked, then it runs (the second answers)", () => {
    const { limiter, clock, block } = fixture(undefined, [
      { id: "claude-1" },
      { id: "claude-2", configDir: "/acc/2" },
    ]);
    block("claude-1", clock.now() + 5000);

    expect(limiter.check()).toEqual({ ok: true });
  });

  it("given every account blocked, when checked, then the notice carries the earliest reset", () => {
    const { limiter, clock, block } = fixture(undefined, [
      { id: "claude-1" },
      { id: "claude-2", configDir: "/acc/2" },
    ]);
    block("claude-1", clock.now() + 5000);
    block("claude-2", clock.now() + 2000);

    expect(limiter.check()).toMatchObject({ ok: false, reason: "blocked", retryAt: clock.now() + 2000 });
  });

  it("given the only account without login, when checked, then it does not block (it is tried and fails with its own notice)", () => {
    const { limiter, clock, block } = fixture();
    block("claude-1", clock.now() + 5000, "needs_login");

    expect(limiter.check()).toEqual({ ok: true });
  });

  it("given one account at the usage limit and the other without login a moment ago, when checked, then it is blocked with the usage notice until the login recheck", () => {
    const { limiter, clock, block } = fixture(undefined, [
      { id: "claude-1" },
      { id: "claude-2", configDir: "/acc/2" },
    ]);
    block("claude-1", clock.now() + 3_600_000);
    block("claude-2", clock.now() + 600_000, "needs_login");

    const verdict = limiter.check();

    expect(verdict).toMatchObject({ ok: false, reason: "blocked", retryAt: clock.now() + 600_000 });
    expect(verdict.ok ? "" : verdict.message).toContain("usage limit");
    clock.advance(600_001);
    expect(limiter.check()).toEqual({ ok: true });
  });

  it("given the only account at the usage limit without a reset time, when checked, then it runs (each request is tried, as before the queue)", () => {
    const { limiter, clock, block } = fixture();
    block("claude-1", clock.now() + 600_000, "usage_limit_no_reset");

    expect(limiter.check()).toEqual({ ok: true });
  });

  it("given two accounts, one at the usage limit without a reset time and the other without login, when checked, then it is held until the first recheck and the notice has no time", () => {
    const { limiter, clock, block } = fixture(undefined, [
      { id: "claude-1" },
      { id: "claude-2", configDir: "/acc/2" },
    ]);
    block("claude-1", clock.now() + 600_000, "usage_limit_no_reset");
    block("claude-2", clock.now() + 300_000, "needs_login");

    const verdict = limiter.check();

    expect(verdict).toMatchObject({ ok: false, reason: "blocked", retryAt: clock.now() + 300_000 });
    expect(verdict.ok ? "" : verdict.message).toBe(
      "I hit the usage limit of the Claude plan and stopped for now. Try again shortly.",
    );
  });

  it("given the only aux account blocked, when each class is checked, then only aux-no-tools is blocked", () => {
    const { limiter, clock, block } = fixture(undefined, [
      { id: "claude-1", classes: ["assistant-turn"] },
      { id: "claude-2", configDir: "/acc/2", classes: ["aux-no-tools"] },
    ]);
    block("claude-2", clock.now() + 5000);

    expect(limiter.check("assistant-turn")).toEqual({ ok: true });
    expect(limiter.check("aux-no-tools")).toMatchObject({ ok: false, reason: "blocked" });
  });

  it("given consecutive failures, when the third is recorded, then the breaker trips; a success resets", () => {
    const { limiter, store } = fixture();

    expect(limiter.recordFailure()).toEqual({ failures: 1, tripped: false });
    expect(limiter.recordFailure()).toEqual({ failures: 2, tripped: false });
    expect(limiter.recordFailure()).toEqual({ failures: 3, tripped: true });
    limiter.recordSuccess();

    expect(store.state.get().consecutiveFailures).toBe(0);
  });

  it("given usage, when read, then it reports last-hour runs and last-24h spend", () => {
    const { limiter, addRun } = fixture();
    addRun("a", 0.25);

    expect(limiter.usage()).toEqual({ spentUsd: 0.25, runsLastHour: 1 });
  });
});

describe("SelfSendRateLimiter", () => {
  it("given more replies than the per-minute limit, when checked, then it throws RATE_LIMITED and recovers after a minute", () => {
    const clock = new FakeClock();
    const limiter = new SelfSendRateLimiter(() => 2, clock);
    limiter.check();
    limiter.check();

    expect(() => limiter.check()).toThrow(WaError);
    try {
      limiter.check();
    } catch (error) {
      expect((error as WaError).code).toBe("RATE_LIMITED");
    }
    clock.advance(60_001);
    expect(() => limiter.check()).not.toThrow();
  });
});
