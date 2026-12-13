/**
 * AC-O-62: the daily dollar limit can be off. With it off a day above 5 dollars of estimate does not block, and the turns
 * per hour limit (which cannot be turned off) still blocks the 21st turn. A configuration that lacks the key keeps 5.
 * Also: the limiter and the running assistant read the configuration on each use, so a change applies without a restart.
 */
import { describe, expect, it } from "vitest";
import { BackendQueue } from "../../../src/agent/backends/index.js";
import type { AssistantParts } from "../../../src/agent/index.js";
import { createAssistantRuntimeFactory, RunLimiter, SqliteAgentStore } from "../../../src/agent/index.js";
import { type AssistantConfig, parseAssistantConfig } from "../../../src/policy/index.js";
import { FakeClock } from "../../helpers/fake-clock.js";

const HOUR = 3_600_000;

function fixture(assistant: Record<string, unknown>) {
  const clock = new FakeClock();
  const store = new SqliteAgentStore({ path: ":memory:", clock });
  const config: AssistantConfig = parseAssistantConfig(assistant);
  const queue = new BackendQueue({ specs: () => config.backends, state: store.backends, clock });
  const limiter = new RunLimiter({
    config: () => config.limits,
    runs: store.runs,
    state: store.state,
    backends: queue,
    clock,
  });
  let count = 0;
  const addRun = (cost: number, at: number) =>
    store.runs.insert({
      runId: `run-${++count}`,
      triggerKind: "phone",
      inboxIds: [],
      startedAt: at,
      endedAt: at,
      status: "ok",
      claudeSessionId: null,
      model: null,
      numTurns: null,
      costUsd: cost,
      failure: null,
      tainted: false,
      delegatedSessionId: null,
    });
  return { clock, config, limiter, addRun };
}

/** Spreads `n` runs over the last day, none in the last hour, costing `total` together. */
function spendOverTheDay(f: ReturnType<typeof fixture>, n: number, total: number): void {
  for (let index = 0; index < n; index += 1) f.addRun(total / n, f.clock.now() - 2 * HOUR - index * 60_000);
}

describe("AC-O-62: the daily dollar limit, off", () => {
  it("Given the limit off, When the day's estimate is above 5 dollars, Then the assistant is not blocked", () => {
    const f = fixture({ limits: { dailyBudgetUsd: null } });
    spendOverTheDay(f, 10, 9);

    expect(f.limiter.check()).toEqual({ ok: true });
    expect(f.limiter.usage().spentUsd).toBeGreaterThan(5);
  });

  it("Given the limit off, When 21 turns happen within an hour, Then the 21st is still blocked by the turns per hour limit", () => {
    const f = fixture({ limits: { dailyBudgetUsd: null } });
    for (let index = 0; index < 20; index += 1) f.addRun(0.5, f.clock.now() - 1000 - index);
    expect(f.limiter.check()).toMatchObject({ ok: false, reason: "rate_limited" });

    const g = fixture({ limits: { dailyBudgetUsd: null } });
    for (let index = 0; index < 19; index += 1) g.addRun(0.5, g.clock.now() - 1000 - index);
    expect(g.limiter.check()).toEqual({ ok: true });
  });

  it("Given the limit turned on at 1 dollar, When the estimate is above it, Then it blocks", () => {
    const f = fixture({ limits: { dailyBudgetUsd: 1 } });
    spendOverTheDay(f, 4, 1.5);

    expect(f.limiter.check()).toMatchObject({ ok: false, reason: "budget" });
  });

  it("Given a configuration that does not mention the limit, When the estimate is above 5, Then it blocks: no installation loosens on its own", () => {
    const f = fixture({});
    spendOverTheDay(f, 4, 6);

    expect(f.config.limits.dailyBudgetUsd).toBe(5);
    expect(f.limiter.check()).toMatchObject({ ok: false, reason: "budget" });
  });
});

describe("a change reaches a running assistant without a restart", () => {
  it("Given the limiter blocking on the budget, When the live settings turn the limit off, Then the next check passes", () => {
    const f = fixture({});
    spendOverTheDay(f, 4, 6);
    expect(f.limiter.check()).toMatchObject({ ok: false, reason: "budget" });
    const runtime = createAssistantRuntimeFactory({} as AssistantParts)({ config: f.config } as never);

    runtime.applyLiveSettings?.({ "assistant.limits.dailyBudgetUsd": null });

    expect(f.limiter.check()).toEqual({ ok: true });
  });

  it("Given values for keys outside the registry, When applied live, Then they are ignored (only the adjustable limits move)", () => {
    const config = parseAssistantConfig({});
    const runtime = createAssistantRuntimeFactory({} as AssistantParts)({ config } as never);

    runtime.applyLiveSettings?.({
      "assistant.runner.maxTurns": 100,
      "assistant.memory.maxEntries": 1,
      "assistant.runner.allowBash": 1,
    });

    expect(config.runner.maxTurns).toBe(100);
    expect(config.memory.maxEntries).toBe(500);
    expect(config.runner.allowBash).toBe(false);
  });
});
