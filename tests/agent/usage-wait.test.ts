import { describe, expect, it } from "vitest";
import type { LimitVerdict } from "../../src/agent/limits.js";
import { SqliteAgentStore } from "../../src/agent/store/agent-store.js";
import { USAGE_WAIT_FALLBACK_DELAY_MS, UsageWaitResumer } from "../../src/agent/usage-wait.js";
import type { InboxRow } from "../../src/core/agent-ports.js";
import { FakeClock } from "../helpers/fake-clock.js";

const SELF = "5511900000000@s.whatsapp.net";
const HOUR = 3_600_000;
const MINUTE = 60_000;

const blocked = (retryAt: number): LimitVerdict => ({
  ok: false,
  reason: "blocked",
  message: "blocked",
  retryAt,
});

function rig(ttlHours = 24, refreshAdvice?: () => Promise<void>) {
  const clock = new FakeClock();
  const store = new SqliteAgentStore({ path: ":memory:", clock });
  const state = {
    verdict: { ok: true } as LimitVerdict,
    paused: false,
    self: SELF as string | null,
    seq: 0,
    freeAt: Number.POSITIVE_INFINITY,
  };
  const recovered: string[][] = [];
  const notices: string[] = [];
  const resumer = new UsageWaitResumer({
    clock,
    logger: { warn: () => undefined, error: () => undefined },
    selfJid: () => state.self,
    messageTtlMs: () => ttlHours * HOUR,
    limiter: { check: () => state.verdict },
    ...(refreshAdvice ? { refreshAdvice } : {}),
    pipeline: () => ({
      isPaused: () => state.paused,
      // Like the real recovery: only rows still parked run, and they become `queued`.
      recoverLate: async ({ ids }) => {
        const run = ids.filter((id) => {
          const row = store.inbox.get(SELF, id);
          return row?.status === "skipped_stale";
        });
        for (const id of run) store.inbox.setStatus(id, "queued", { reason: null });
        recovered.push(run);
        return { ran: run.length };
      },
    }),
    inbox: store.inbox,
    announce: async (text) => {
      notices.push(text);
    },
  });
  /** A request that was parked (as the pipeline does) and handed to the resumer. */
  const park = (id: string, ageMs = 0, retryAt?: number) => {
    state.seq += 1;
    const row: InboxRow = {
      messageId: id,
      chatJid: SELF,
      seq: state.seq,
      source: "phone",
      kind: "text",
      msgTimestamp: clock.now() - ageMs,
      receivedAt: clock.now(),
      status: "skipped_stale",
      reason: "usage_wait",
      runId: null,
      textLen: 5,
    };
    store.inbox.begin(row);
    resumer.park([id], retryAt);
  };
  const advance = async (ms: number) => {
    clock.advance(ms);
    await resumer.flush();
  };
  return { clock, store, state, recovered, notices, resumer, park, advance };
}

describe("UsageWaitResumer", () => {
  it("(a) Given every account at its limit, When a request is parked, Then nothing runs and one timer is aimed at the return", async () => {
    const r = rig();
    r.state.verdict = blocked(r.clock.now() + 2 * HOUR);

    r.park("A", 0, r.clock.now() + 2 * HOUR);
    await r.advance(HOUR);

    expect(r.recovered).toEqual([]);
    expect(r.notices).toEqual([]);
    expect(r.resumer.count).toBe(1);
    expect(r.clock.pendingTimers).toBe(1);
  });

  it("(b) Given a parked request, When the account is back at the retry time, Then the recovery runs ONCE with the right ids and the owner is told", async () => {
    const r = rig();
    const retryAt = r.clock.now() + 30 * MINUTE;
    r.state.verdict = blocked(retryAt);
    r.park("A", 0, retryAt);
    r.park("B", 0, retryAt);

    r.state.verdict = { ok: true };
    await r.advance(30 * MINUTE);

    expect(r.recovered).toEqual([["A", "B"]]);
    expect(r.notices).toHaveLength(1);
    expect(r.notices[0]).toContain("An account is available again");
    expect(r.notices[0]).toContain("2 requests");
    expect(r.resumer.count).toBe(0);
    expect(r.clock.pendingTimers).toBe(0);
  });

  it("(c) Given the limit is still there at the retry time, When the timer fires, Then it re-aims at the new time and runs nothing", async () => {
    const r = rig();
    const first = r.clock.now() + 30 * MINUTE;
    r.state.verdict = blocked(first);
    r.park("A", 0, first);

    r.state.verdict = blocked(r.clock.now() + 90 * MINUTE);
    await r.advance(30 * MINUTE);

    expect(r.recovered).toEqual([]);
    expect(r.resumer.count).toBe(1);
    expect(r.clock.pendingTimers).toBe(1);

    r.state.verdict = { ok: true };
    await r.advance(60 * MINUTE);

    expect(r.recovered).toEqual([["A"]]);
  });

  it("Given a block without a time (budget or rate), When the timer fires and it persists, Then it waits the fallback delay, with a single timer", async () => {
    const r = rig();
    r.state.verdict = { ok: false, reason: "budget", message: "budget" };
    r.park("A");

    await r.advance(USAGE_WAIT_FALLBACK_DELAY_MS);
    await r.advance(USAGE_WAIT_FALLBACK_DELAY_MS);

    expect(r.recovered).toEqual([]);
    expect(r.clock.pendingTimers).toBe(1);
  });

  it("(d) Given a parked request and a timer far away, When poke finds an account free, Then it resumes before the time", async () => {
    const r = rig();
    r.state.verdict = blocked(r.clock.now() + 3 * HOUR);
    r.park("A", 0, r.clock.now() + 3 * HOUR);

    r.state.verdict = { ok: true };
    r.resumer.poke();
    await r.resumer.flush();

    expect(r.recovered).toEqual([["A"]]);
    expect(r.clock.now()).toBeLessThan(1_800_000_000_000 + HOUR);
  });

  it("(d) Given a poke while every account is still blocked, Then nothing runs and the wait goes on", async () => {
    const r = rig();
    r.state.verdict = blocked(r.clock.now() + HOUR);
    r.park("A", 0, r.clock.now() + HOUR);

    r.resumer.poke();
    await r.resumer.flush();

    expect(r.recovered).toEqual([]);
    expect(r.resumer.count).toBe(1);
  });

  it("(e) Given rows parked before a restart, When the daemon boots, Then they are waited for again and resumed when an account is free", async () => {
    const r = rig();
    // Parked by the previous process: only the database remembers.
    r.park("A", 5 * MINUTE);
    const reborn = new UsageWaitResumer({
      clock: r.clock,
      logger: { warn: () => undefined, error: () => undefined },
      selfJid: () => SELF,
      messageTtlMs: () => 24 * HOUR,
      limiter: { check: () => r.state.verdict },
      pipeline: () => ({
        isPaused: () => false,
        recoverLate: async ({ ids }) => {
          r.recovered.push([...ids]);
          return { ran: ids.length };
        },
      }),
      inbox: r.store.inbox,
      announce: async (text) => {
        r.notices.push(text);
      },
    });
    r.resumer.stop();
    r.recovered.length = 0;

    reborn.start();
    expect(reborn.count).toBe(1);
    r.clock.advance(2000);
    await reborn.flush();

    expect(r.recovered).toEqual([["A"]]);
  });

  it("(f) Given a parked request older than the validity, When the account is back, Then it is NOT run, only kept as a late message, and the owner is told", async () => {
    const r = rig(2);
    r.park("OLD", 3 * HOUR, r.clock.now() + MINUTE);
    r.park("NEW", 10 * MINUTE, r.clock.now() + MINUTE);

    await r.advance(MINUTE);

    expect(r.recovered).toEqual([["NEW"]]);
    expect(r.store.inbox.get(SELF, "OLD")).toMatchObject({ status: "skipped_stale", reason: "stale" });
    expect(r.notices.join("\n")).toContain("did not resume 1 request(s)");
  });

  it("(f) Given rows older than the validity at boot, When the daemon starts, Then they do not arm the wait", () => {
    const r = rig(1);
    r.park("OLD", 2 * HOUR);
    r.resumer.stop();
    const reborn = new UsageWaitResumer({
      clock: r.clock,
      logger: { warn: () => undefined, error: () => undefined },
      selfJid: () => SELF,
      messageTtlMs: () => HOUR,
      limiter: { check: () => ({ ok: true }) },
      pipeline: () => null,
      inbox: r.store.inbox,
      announce: async () => undefined,
    });

    reborn.start();

    expect(reborn.count).toBe(0);
    expect(r.clock.pendingTimers).toBe(0);
  });

  it("(g) Given the assistant is paused, When the account is back, Then nothing resumes and the messages stay parked until /resume pokes it", async () => {
    const r = rig();
    r.park("A", 0, r.clock.now() + MINUTE);
    r.state.paused = true;

    await r.advance(MINUTE);

    expect(r.recovered).toEqual([]);
    expect(r.notices).toEqual([]);
    expect(r.store.inbox.get(SELF, "A")).toMatchObject({ status: "skipped_stale", reason: "usage_wait" });

    r.state.paused = false;
    r.resumer.poke();
    await r.resumer.flush();

    expect(r.recovered).toEqual([["A"]]);
  });

  it("(h) Given a resumed request, When the timer and a poke fire again, Then it is not run twice", async () => {
    const r = rig();
    r.park("A", 0, r.clock.now() + MINUTE);
    await r.advance(MINUTE);
    r.resumer.poke();
    r.resumer.poke();
    await r.advance(HOUR);

    expect(r.recovered).toEqual([["A"]]);
    expect(r.notices).toHaveLength(1);
  });

  it("(h) Given a parked request another run already handled, When the account is back, Then it is not run again", async () => {
    const r = rig();
    r.park("A", 0, r.clock.now() + MINUTE);
    r.store.inbox.setStatus("A", "done", { reason: null });

    await r.advance(MINUTE);

    expect(r.recovered).toEqual([]);
    expect(r.notices).toEqual([]);
    expect(r.resumer.count).toBe(0);
  });

  it("Given WhatsApp is not connected yet, When the timer fires, Then it waits a short time and resumes once the self chat is known", async () => {
    const r = rig();
    r.park("A", 0, r.clock.now() + MINUTE);
    r.state.self = null;

    await r.advance(MINUTE);
    expect(r.recovered).toEqual([]);

    r.state.self = SELF;
    await r.advance(60_000);
    expect(r.recovered).toEqual([["A"]]);
  });

  it("Given the recovery throws, When it fails, Then the ids come back to the wait and are tried again", async () => {
    const r = rig();
    let calls = 0;
    const flaky = new UsageWaitResumer({
      clock: r.clock,
      logger: { warn: () => undefined, error: () => undefined },
      selfJid: () => SELF,
      messageTtlMs: () => 24 * HOUR,
      limiter: { check: () => ({ ok: true }) },
      pipeline: () => ({
        isPaused: () => false,
        recoverLate: async () => {
          calls += 1;
          if (calls === 1) throw new Error("boom");
          return { ran: 1 };
        },
      }),
      inbox: r.store.inbox,
      announce: async () => undefined,
    });
    r.park("A");
    r.resumer.stop();
    flaky.park(["A"], r.clock.now() + MINUTE);

    r.clock.advance(MINUTE);
    await flaky.flush();
    expect(flaky.count).toBe(1);

    r.clock.advance(USAGE_WAIT_FALLBACK_DELAY_MS);
    await flaky.flush();
    expect(calls).toBe(2);
    expect(flaky.count).toBe(0);
  });
});

describe("UsageWaitResumer with the account manager's advice", () => {
  it("Given a request parked until a far reset, When the manager later sees an account free, Then it resumes at the next look and not at the reset", async () => {
    const r = rig(24, async () => {
      if (r.clock.now() >= r.state.freeAt) r.state.verdict = { ok: true };
    });
    const retryAt = r.clock.now() + 5 * HOUR;
    r.state.verdict = blocked(retryAt);
    r.state.freeAt = r.clock.now() + 3 * MINUTE;

    r.park("A", 0, retryAt);
    await r.advance(2 * MINUTE);
    expect(r.recovered).toEqual([]);

    await r.advance(2 * MINUTE);

    expect(r.recovered).toEqual([["A"]]);
    expect(r.notices[0]).toContain("An account is available again");
  });

  it("Given the advice keeps saying blocked, When looks pass, Then nothing runs and one timer stays aimed", async () => {
    let looks = 0;
    const r = rig(24, async () => {
      looks += 1;
    });
    r.state.verdict = blocked(r.clock.now() + 5 * HOUR);

    r.park("A", 0, r.clock.now() + 5 * HOUR);
    for (let i = 0; i < 5; i += 1) await r.advance(2 * MINUTE);

    expect(r.recovered).toEqual([]);
    expect(looks).toBeGreaterThanOrEqual(4);
    expect(r.clock.pendingTimers).toBe(1);
  });

  it("Given the manager call fails, When the wait looks, Then the wait still decides from the limiter", async () => {
    const r = rig(24, async () => {
      throw new Error("cca unavailable");
    });
    r.state.verdict = blocked(r.clock.now() + 10 * MINUTE);
    r.park("A", 0, r.clock.now() + 10 * MINUTE);

    r.state.verdict = { ok: true };
    await r.advance(10 * MINUTE);

    expect(r.recovered).toEqual([["A"]]);
  });
});
