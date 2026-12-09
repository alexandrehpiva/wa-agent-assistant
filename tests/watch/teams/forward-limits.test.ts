/**
 * Caps of the work-request forwarding: the evaluation has a time cap and each watch leaves at most 10 messages per
 * hour in the inbox (above that nothing is evaluated or forwarded, and the owner gets one line per hour).
 */
import { describe, expect, it } from "vitest";
import {
  forwardTeamsWork,
  WatchForwardLimiter,
  type WatchForwardRequest,
} from "../../../src/watch/teams/forward.js";
import { WATCH_FORWARDS_PER_HOUR } from "../../../src/watch/teams/forward-text.js";
import { DEFAULT_CONTEXT, type WatchJob, type WatchTarget } from "../../../src/watch/types.js";
import { FakeClock } from "../../helpers/fake-clock.js";

const SESSION = "0a1b2c3d-0000-4000-8000-00000000abcd";
const JOB = {
  id: "w1",
  name: "Acme Project",
  instructions: "",
  context: { ...DEFAULT_CONTEXT, workSession: SESSION },
} as unknown as WatchJob;
const TARGET = { label: "Carol", kind: "person" } as WatchTarget;
const REF = { account: "work", chatId: "19:carol@unq.gbl.spaces" };
const MESSAGES = [
  { id: "m1", at: 1_800_000_000_000, author: "Carol", fromSelf: false, text: "send the volumetry" },
];
const WORK = JSON.stringify({ asksForWork: true, task: "Look up the volumetry", needsOwnerDecision: false });

function setup(
  opts: { deliverOk?: () => boolean; run?: () => Promise<{ ok: boolean; text: string; runId: null }> } = {},
) {
  const clock = new FakeClock(1_800_000_000_000);
  const said: string[] = [];
  const delivered: WatchForwardRequest[] = [];
  const runOptions: ({ timeoutMs?: number } | undefined)[] = [];
  const ports = {
    runner: {
      run: async (_prompt: string, options?: { timeoutMs?: number }) => {
        runOptions.push(options);
        return opts.run ? opts.run() : { ok: true, text: WORK, runId: null };
      },
    },
    send: async (text: string) => {
      said.push(text);
    },
    forward: {
      ready: () => true,
      deliver: async (request: WatchForwardRequest) => {
        delivered.push(request);
        return (opts.deliverOk?.() ?? true)
          ? { ok: true as const, sessionName: "Session", deliveryNote: "It is busy." }
          : { ok: false as const, reason: "refused" as const };
      },
    },
    forwardLimit: new WatchForwardLimiter(() => clock.now()),
  };
  const once = () =>
    forwardTeamsWork({ job: JOB, target: TARGET, ref: REF, messages: MESSAGES, at: clock.now() }, ports);
  return { clock, said, delivered, runOptions, ports, once };
}

describe("per-watch hourly cap of forwards", () => {
  it("given 10 forwards in the hour, when an 11th and a 12th burst come, then neither is evaluated nor forwarded and the owner gets one line", async () => {
    const t = setup();
    for (let i = 0; i < WATCH_FORWARDS_PER_HOUR; i++) {
      expect(await t.once()).toBe("forwarded");
      t.clock.advance(60_000);
    }
    t.said.length = 0;
    expect(await t.once()).toBe("limited");
    expect(await t.once()).toBe("limited");
    expect(t.runOptions).toHaveLength(WATCH_FORWARDS_PER_HOUR);
    expect(t.delivered).toHaveLength(WATCH_FORWARDS_PER_HOUR);
    expect(t.said).toHaveLength(1);
    expect(t.said[0]).toContain(
      'The watch "Acme Project" has already forwarded 10 requests to the work session in the last hour',
    );
  });

  it("given the cap was hit, when an hour passes since the oldest forward, then the next request is forwarded again", async () => {
    const t = setup();
    for (let i = 0; i < WATCH_FORWARDS_PER_HOUR; i++) await t.once();
    expect(await t.once()).toBe("limited");
    t.clock.advance(3_600_000);
    expect(await t.once()).toBe("forwarded");
  });

  it("given a delivery the box refuses, when it fails, then it does not use a slot of the cap", async () => {
    let ok = false;
    const t = setup({ deliverOk: () => ok });
    for (let i = 0; i < WATCH_FORWARDS_PER_HOUR; i++) expect(await t.once()).toBe("delivery_failed");
    ok = true;
    expect(await t.once()).toBe("forwarded");
  });

  it("given the cap hit for one watch, when another watch forwards, then the other is not limited", async () => {
    const t = setup();
    for (let i = 0; i < WATCH_FORWARDS_PER_HOUR; i++) await t.once();
    expect(t.ports.forwardLimit.full("w1")).toBe(true);
    expect(t.ports.forwardLimit.full("w2")).toBe(false);
  });
});

describe("evaluation time cap", () => {
  it("given an evaluation that never ends, when the cap passes, then nothing is forwarded, the owner gets one line and the runner was given the cap", async () => {
    const t = setup({ run: () => new Promise(() => undefined) });
    const outcome = await forwardTeamsWork(
      { job: JOB, target: TARGET, ref: REF, messages: MESSAGES, at: t.clock.now() },
      { ...t.ports, forwardTimeoutMs: 50 },
    );
    expect(outcome).toBe("unavailable");
    expect(t.delivered).toHaveLength(0);
    expect(t.runOptions).toEqual([{ timeoutMs: 50 }]);
    expect(t.said).toEqual([
      "[Watches] I could not assess whether the Teams message (Carol) asks for work; nothing was forwarded to the session.",
    ]);
  });

  it("given no cap from the daemon, when the evaluation runs, then the runner is given the 60 s default", async () => {
    const t = setup();
    await t.once();
    expect(t.runOptions).toEqual([{ timeoutMs: 60_000 }]);
  });
});
