import { afterEach, describe, expect, it } from "vitest";
import type { WaError } from "../../src/core/types.js";
import { PolicyEngine } from "../../src/policy/policy-engine.js";
import { SqliteStore } from "../../src/store/sqlite-store.js";
import { ANA, build, config, fakeTime, recordSend } from "./helpers.js";

const stores: SqliteStore[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
});

const NO_JITTER = { jitterMinMs: 0, jitterMaxMs: 0 };
const LIMITS = {
  perMinute: 3,
  perHour: 100,
  perDay: 1000,
  perChatPerMinute: 100,
  interactionsPerMinute: 30,
  ...NO_JITTER,
};

function setup(
  limits: Partial<typeof LIMITS> = {},
  opts: Parameters<typeof build>[1] = {},
  extra: Parameters<typeof build>[0] = {},
) {
  const b = build({ mode: "send", rateLimits: { ...LIMITS, ...limits }, ...extra }, opts);
  stores.push(b.store);
  return b;
}

async function rejection(promise: Promise<unknown>): Promise<WaError> {
  try {
    await promise;
  } catch (e) {
    return e as WaError;
  }
  throw new Error("expected RATE_LIMITED");
}

describe("rate limiting", () => {
  it("given sends below the per-minute limit, when acquiring, then it succeeds", async () => {
    const { engine, store, time } = setup();
    recordSend(store, time.state.now - 1000);
    recordSend(store, time.state.now - 500);
    await expect(engine.acquireSendSlot(ANA)).resolves.toBeDefined();
  });

  it("given sends at the limit, when acquiring, then RATE_LIMITED with retryAfterMs until the oldest expires", async () => {
    const { engine, store, time } = setup();
    const now = time.state.now;
    recordSend(store, now - 50_000);
    recordSend(store, now - 20_000);
    recordSend(store, now - 10_000);
    const error = await rejection(engine.acquireSendSlot(ANA));
    expect(error.code).toBe("RATE_LIMITED");
    expect(error.details?.retryAfterMs).toBe(10_000); // o de -50s sai da janela em 10s
    expect(error.details?.limitKey).toBe("policy.rateLimits.perMinute");
    expect(error.message).toContain("policy.rateLimits.perMinute");
  });

  it("given the boundary, when exactly one window has passed, then the old send no longer counts", async () => {
    const { engine, store, time } = setup();
    const now = time.state.now;
    recordSend(store, now - 60_000); // exactly 60s ago: outside the window
    recordSend(store, now - 1_000);
    recordSend(store, now - 500);
    await expect(engine.acquireSendSlot(ANA)).resolves.toBeDefined();
  });

  it("given the boundary, when 59.999s ago, then the send still counts", async () => {
    const { engine, store, time } = setup();
    const now = time.state.now;
    recordSend(store, now - 59_999);
    recordSend(store, now - 1_000);
    recordSend(store, now - 500);
    const error = await rejection(engine.acquireSendSlot(ANA));
    expect(error.details?.retryAfterMs).toBe(1);
  });

  it("given a blocked state, when the clock advances by retryAfterMs, then acquiring succeeds", async () => {
    const { engine, store, time } = setup();
    const now = time.state.now;
    recordSend(store, now - 50_000);
    recordSend(store, now - 20_000);
    recordSend(store, now - 10_000);
    const error = await rejection(engine.acquireSendSlot(ANA));
    time.state.now += error.details?.retryAfterMs as number;
    await expect(engine.acquireSendSlot(ANA)).resolves.toBeDefined();
  });

  it("given the hour limit, when exceeded, then it names perHour and waits for the oldest in the hour", async () => {
    const { engine, store, time } = setup({ perMinute: 50, perHour: 2 });
    const now = time.state.now;
    recordSend(store, now - 3_000_000);
    recordSend(store, now - 1_000_000);
    const error = await rejection(engine.acquireSendSlot(ANA));
    expect(error.details).toMatchObject({ limitKey: "policy.rateLimits.perHour", retryAfterMs: 600_000 });
  });

  it("given the day limit, when exceeded, then it names perDay", async () => {
    const { engine, store, time } = setup({ perMinute: 50, perHour: 50, perDay: 1 });
    recordSend(store, time.state.now - 80_000_000);
    const error = await rejection(engine.acquireSendSlot(ANA));
    expect(error.details).toMatchObject({ limitKey: "policy.rateLimits.perDay" });
  });

  it("given the per-chat limit, when one chat is saturated, then another chat is still allowed", async () => {
    const { engine, store, time } = setup({ perMinute: 50, perChatPerMinute: 1 });
    recordSend(store, time.state.now - 1_000, ANA);
    const error = await rejection(engine.acquireSendSlot(ANA));
    expect(error.details).toMatchObject({ limitKey: "policy.rateLimits.perChatPerMinute" });
    await expect(engine.acquireSendSlot("5511999990002@s.whatsapp.net")).resolves.toBeDefined();
  });

  it("given non-send audit entries, when counting, then they do not consume the quota", async () => {
    const { engine, store, time } = setup();
    for (let i = 0; i < 5; i++) recordSend(store, time.state.now - 100, ANA, "react");
    await expect(engine.acquireSendSlot(ANA)).resolves.toBeDefined();
  });

  it("given concurrent acquisitions, when slots are not released, then they count against the limit", async () => {
    const { engine } = setup();
    await engine.acquireSendSlot(ANA);
    await engine.acquireSendSlot(ANA);
    await engine.acquireSendSlot(ANA);
    const error = await rejection(engine.acquireSendSlot(ANA));
    expect(error.code).toBe("RATE_LIMITED");
  });

  it("given a released slot, when acquiring again, then the reservation no longer counts", async () => {
    const { engine } = setup({ perMinute: 1 });
    const slot = await engine.acquireSendSlot(ANA);
    slot.release();
    await expect(engine.acquireSendSlot(ANA)).resolves.toBeDefined();
  });

  it("given simultaneous calls, when started in parallel, then reservations are atomic", async () => {
    const { engine } = setup({ perMinute: 2 });
    const results = await Promise.allSettled([1, 2, 3, 4].map(() => engine.acquireSendSlot(ANA)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
  });

  it("given a leaked reservation, when its TTL passes, then it stops blocking", async () => {
    const { engine, time } = setup({ perMinute: 1 });
    await engine.acquireSendSlot(ANA);
    time.state.now += 121_000;
    await expect(engine.acquireSendSlot(ANA)).resolves.toBeDefined();
  });
});

describe("jitter", () => {
  const jitter = { jitterMinMs: 800, jitterMaxMs: 3500 };

  it("given random=0, when acquiring, then it sleeps the minimum", async () => {
    const { engine, time } = setup(jitter, { random: () => 0 });
    await engine.acquireSendSlot(ANA);
    expect(time.state.sleeps).toEqual([800]);
  });

  it("given random just below 1, when acquiring, then it sleeps the maximum (inclusive)", async () => {
    const { engine, time } = setup(jitter, { random: () => 0.9999999 });
    await engine.acquireSendSlot(ANA);
    expect(time.state.sleeps).toEqual([3500]);
  });

  it("given random values across [0,1), when acquiring many times, then every sleep is within bounds", async () => {
    let n = 0;
    const { engine, time } = setup(
      { ...jitter, perMinute: 1000, perChatPerMinute: 1000 },
      { random: () => (n++ % 100) / 100 },
    );
    for (let i = 0; i < 100; i++) await engine.acquireSendSlot(ANA);
    expect(time.state.sleeps.every((ms) => ms >= 800 && ms <= 3500)).toBe(true);
    expect(new Set(time.state.sleeps).size).toBeGreaterThan(50);
  });

  it("given min equals max, when acquiring, then the delay is exactly that value", async () => {
    const { engine, time } = setup({ jitterMinMs: 1000, jitterMaxMs: 1000 }, { random: () => 0.7 });
    await engine.acquireSendSlot(ANA);
    expect(time.state.sleeps).toEqual([1000]);
  });

  it("given the limit is hit, when acquiring, then it throws before sleeping", async () => {
    const { engine, store, time } = setup({ ...jitter, perMinute: 1 });
    recordSend(store, time.state.now - 10);
    await rejection(engine.acquireSendSlot(ANA));
    expect(time.state.sleeps).toEqual([]);
  });

  it("given dry run, when acquiring, then no jitter is applied but limits still are", async () => {
    const { engine, store, time } = setup({ ...jitter, perMinute: 1 }, {}, { dryRun: true });
    await engine.acquireSendSlot(ANA);
    expect(time.state.sleeps).toEqual([]);
    recordSend(store, time.state.now);
    await expect(engine.acquireSendSlot("5511999990002@s.whatsapp.net")).rejects.toMatchObject({
      code: "RATE_LIMITED",
    });
  });

  it("given a failing sleep, when acquiring, then the reservation is released", async () => {
    const store = new SqliteStore(":memory:");
    stores.push(store);
    const time = fakeTime();
    const failing = new PolicyEngine(
      config({ mode: "send", rateLimits: { ...LIMITS, perMinute: 1, jitterMinMs: 5, jitterMaxMs: 5 } }),
      store,
      time.clock,
      async () => {
        throw new Error("sleep failed");
      },
    );
    await expect(failing.acquireSendSlot(ANA)).rejects.toThrow("sleep failed");
    await expect(failing.acquireSendSlot(ANA)).rejects.toThrow("sleep failed");
  });
});

describe("interactions limiter", () => {
  it("given interactionsPerMinute 2, when taking three interaction slots in a minute, then the third is RATE_LIMITED naming the key", async () => {
    const { engine } = setup({}, {}, { rateLimits: { ...LIMITS, interactionsPerMinute: 2 } });
    engine.acquireInteractionSlot();
    engine.acquireInteractionSlot();
    const error = await rejection(Promise.resolve().then(() => engine.acquireInteractionSlot()));
    expect(error).toMatchObject({
      code: "RATE_LIMITED",
      details: { limitKey: "policy.rateLimits.interactionsPerMinute" },
    });
    expect(error.message).toMatch(/interactionsPerMinute/);
  });

  it("given a full window, when a minute passes, then interactions are allowed again without any jitter sleep", async () => {
    const b = setup({}, {}, { rateLimits: { ...LIMITS, interactionsPerMinute: 1 } });
    b.engine.acquireInteractionSlot();
    b.time.state.now += 60_000;
    b.engine.acquireInteractionSlot();
    expect(b.time.state.sleeps).toEqual([]);
  });

  it("given interactions at the limit, when sending a message, then the send limiter is unaffected", async () => {
    const b = setup({}, {}, { rateLimits: { ...LIMITS, interactionsPerMinute: 1 } });
    b.engine.acquireInteractionSlot();
    const slot = await b.engine.acquireSendSlot(ANA);
    slot.release();
  });
});
