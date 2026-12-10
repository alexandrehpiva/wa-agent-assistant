/**
 * The incident: every account of the queue is at its usage limit when the owner writes. The request is kept (not
 * dropped), the owner is told the truth, and when an account comes back the assistant resumes it by itself.
 */
import { describe, expect, it } from "vitest";
import { UsageWaitResumer } from "../../../src/agent/usage-wait.js";
import type { InboundCandidate } from "../../../src/core/agent-ports.js";
import type { Message } from "../../../src/core/types.js";
import { HOME_ACCOUNT_LABEL } from "../../../src/policy/assistant-config-schema.js";
import { candidate, createHarness, flush, type Harness, SELF_JID } from "./helpers.js";

const HOUR = 3_600_000;
const NOW = 1_800_000_000_000;

function stored(c: InboundCandidate): Message {
  return {
    id: c.messageId,
    chatJid: c.chatJid,
    seq: c.seq,
    senderJid: SELF_JID,
    senderName: null,
    fromMe: c.fromMe,
    timestamp: c.timestamp,
    kind: c.kind,
    text: c.text,
    quotedMessageId: c.quotedMessageId,
    forwarded: c.forwarded,
    media: c.media,
    starred: false,
    edited: false,
    deleted: false,
    reactions: {},
  };
}

/** Harness with the resumer wired as in the runtime (the pipeline exists only after the resumer). */
function rig(extraDeps: Record<string, unknown> = {}) {
  let resumer: UsageWaitResumer | null = null;
  const h: Harness = createHarness({
    deps: {
      ...extraDeps,
      usageWait: {
        park: (ids, retryAt) => resumer?.park(ids, retryAt),
        poke: () => resumer?.poke(),
      },
    },
  });
  resumer = new UsageWaitResumer({
    clock: h.clock,
    logger: { warn: () => undefined, error: () => undefined },
    selfJid: () => h.selfJid.value,
    messageTtlMs: () => 24 * HOUR,
    limiter: h.limiter,
    pipeline: () => h.pipeline,
    inbox: h.store.inbox,
    announce: (text) => h.pipeline.announceOwner(text),
  });
  const block = (untilMs: number) =>
    h.store.backends.recordBlock(
      { account: HOME_ACCOUNT_LABEL, backendId: "claude-1" },
      { reason: "usage_limit", until: untilMs, failure: "usage_limit" },
    );
  const ask = async (text: string) => {
    const c = candidate({ text, timestamp: h.clock.now() - 1000, receivedAt: h.clock.now() }, h.clock.now());
    h.messages.set(c.messageId, stored(c));
    await h.send(c);
    await h.drain();
    return c;
  };
  const settle = async () => {
    await resumer?.flush();
    await flush();
    await h.drain();
    await h.pipeline.idle();
  };
  return { h, resumer, block, ask, settle };
}

describe("usage limit on every account: park and resume", () => {
  it("Given every account at its limit, When the owner asks, Then nothing runs, the request is parked and the notice is honest", async () => {
    const { h, resumer, block, ask } = rig();
    block(NOW + 2 * HOUR);

    const c = await ask("what is on my agenda?");

    expect(h.runner.requests).toHaveLength(0);
    expect(h.store.inbox.get(SELF_JID, c.messageId)).toMatchObject({
      status: "skipped_stale",
      reason: "usage_wait",
    });
    expect(resumer.count).toBe(1);
    const notice = h.reply.texts().join("\n");
    expect(notice).toContain("I kept it and I will resume it on my own");
    expect(notice).not.toContain("I will come back on my own");
  });

  it("Given a parked request, When an account comes back at the retry time, Then the request is answered by itself and the owner is told it is back", async () => {
    const { h, block, ask, settle } = rig();
    block(NOW + 2 * HOUR);
    const c = await ask("what is on my agenda?");
    h.runner.enqueue({ text: "Two meetings today." });

    h.clock.advance(2 * HOUR + 1000);
    await settle();

    expect(h.runner.requests).toHaveLength(1);
    expect(h.runner.requests[0]?.prompt).toContain("what is on my agenda?");
    expect(h.store.inbox.get(SELF_JID, c.messageId)?.status).toBe("done");
    const texts = h.reply.texts();
    expect(texts.some((t) => t.includes("An account is available again"))).toBe(true);
    expect(texts.at(-1)).toBe("Two meetings today.");
  });

  it("Given the run itself hit the limit on the last free account, When it fails with no tool calls, Then the request is parked, not failed, and resumes later", async () => {
    const { h, ask, settle } = rig();
    const resetsAtSec = Math.floor((NOW + 3_600_000) / 1000);
    h.runner.enqueue({ ok: false, failure: "usage_limit", usageLimitResetsAt: resetsAtSec, text: "" });

    const c = await ask("remind me of the contract");

    expect(h.store.inbox.get(SELF_JID, c.messageId)).toMatchObject({
      status: "skipped_stale",
      reason: "usage_wait",
    });
    expect(h.reply.texts().join("\n")).toContain("I kept it and I will resume it on my own");
    // The breaker count is the one the queue already had: untouched by the parking.
    expect(h.store.state.get().paused).toBe(false);

    h.runner.enqueue({ text: "The contract ends in June." });
    h.clock.advance(HOUR + 1000);
    await settle();

    expect(h.store.inbox.get(SELF_JID, c.messageId)?.status).toBe("done");
    expect(h.reply.texts().at(-1)).toBe("The contract ends in June.");
  });

  it("Given the account is still blocked at the retry time, When the timer fires, Then the request is not run and the wait goes on", async () => {
    const { h, resumer, block, ask, settle } = rig();
    block(NOW + HOUR);
    const c = await ask("anything");

    block(NOW + 3 * HOUR);
    h.clock.advance(HOUR + 1000);
    await settle();

    expect(h.runner.requests).toHaveLength(0);
    expect(h.store.inbox.get(SELF_JID, c.messageId)?.reason).toBe("usage_wait");
    expect(resumer.count).toBe(1);
  });

  it("Given a resumed request that finds the accounts blocked again, When it is parked once more, Then the owner is not told a second time that it was kept", async () => {
    let reblock: (() => void) | null = null;
    const { h, block, ask, settle, resumer } = rig({ refreshAdvice: async () => reblock?.() });
    block(NOW + HOUR);
    const c = await ask("anything");
    reblock = () => {
      reblock = null;
      block(NOW + 3 * HOUR);
    };

    h.clock.advance(HOUR + 1000);
    await settle();

    expect(h.runner.requests).toHaveLength(0);
    expect(h.store.inbox.get(SELF_JID, c.messageId)?.reason).toBe("usage_wait");
    expect(resumer.count).toBe(1);
    expect(h.reply.texts().filter((t) => t.includes("I kept it and I will resume it"))).toHaveLength(1);
  });

  it("Given the assistant is paused while a request waits, When the account is back, Then it stays parked and /resume resumes it", async () => {
    const { h, block, ask, settle } = rig();
    block(NOW + HOUR);
    const c = await ask("anything");
    h.pipeline.pause("going offline");

    h.clock.advance(HOUR + 1000);
    await settle();

    expect(h.runner.requests).toHaveLength(0);
    expect(h.store.inbox.get(SELF_JID, c.messageId)?.reason).toBe("usage_wait");

    h.runner.enqueue({ text: "done" });
    await h.pipeline.resume("cli");
    await settle();

    expect(h.store.inbox.get(SELF_JID, c.messageId)?.status).toBe("done");
  });

  it("Given every account recorded as blocked but the account manager now sees one free, When the owner asks, Then the advice is read before the limiter decides and the request runs", async () => {
    const { h, block } = rigWithAdvice();
    block(NOW + 2 * HOUR);

    const c = candidate(
      { text: "ping", timestamp: h.clock.now() - 1000, receivedAt: h.clock.now() },
      h.clock.now(),
    );
    h.messages.set(c.messageId, stored(c));
    await h.send(c);
    await h.drain();

    expect(h.runner.requests).toHaveLength(1);
    expect(h.store.inbox.get(SELF_JID, c.messageId)?.status).not.toBe("skipped_stale");
  });
});

/** Like `rig`, with an account manager whose fresh reading shows the blocked account is free (a later success). */
function rigWithAdvice() {
  const h: Harness = createHarness({
    deps: {
      refreshAdvice: async () => {
        h.store.backends.recordSuccess(
          { account: HOME_ACCOUNT_LABEL, backendId: "claude-1" },
          { startedAt: h.clock.now() + 1, answeredMain: false },
        );
      },
    },
  });
  const block = (untilMs: number) =>
    h.store.backends.recordBlock(
      { account: HOME_ACCOUNT_LABEL, backendId: "claude-1" },
      { reason: "usage_limit", until: untilMs, failure: "usage_limit" },
    );
  return { h, block };
}
