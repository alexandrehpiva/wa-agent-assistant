import { describe, expect, it } from "vitest";
import { createReplySender, type ReplyAuditEvent } from "../../../src/agent/reply/reply-sender.js";
import { FakeClock } from "../../helpers/fake-clock.js";
import { FakeLedger, FakeSelfSender } from "../../helpers/fake-self-sender.js";

function setup(options: Partial<Parameters<typeof createReplySender>[0]> = {}) {
  const events: string[] = [];
  const ledger = new FakeLedger(events);
  const sender = new FakeSelfSender(ledger, events);
  const clock = new FakeClock();
  const audit: ReplyAuditEvent[] = [];
  let n = 0;
  const replies = createReplySender({
    sender,
    ledger,
    clock,
    audit: (e) => audit.push(e),
    newMessageId: () => `ID${++n}`,
    ...options,
  });
  return { events, ledger, sender, clock, audit, replies };
}

const longText = (): string =>
  Array.from({ length: 100 }, (_, i) => `Paragraph ${i} ${"x".repeat(88)}`).join("\n\n");

describe("createReplySender", () => {
  it("Given a short reply when replying then one prefixed part is sent as a reply", async () => {
    const { sender, replies } = setup();
    const result = await replies.reply({ runId: "r1", text: "hi", purpose: "reply" });
    expect(result).toEqual({ parts: 1, redactions: 0 });
    expect(sender.sent).toHaveLength(1);
    expect(sender.sent[0]).toMatchObject({ text: "hi", messageId: "ID1", purpose: "reply" });
  });

  it("Given a 10000-char reply when replying then 4 parts with (i/n) and every part registered before any send", async () => {
    const { sender, events, ledger, replies } = setup();
    const result = await replies.reply({ runId: "r1", text: longText(), purpose: "reply" });
    expect(result.parts).toBe(4);
    expect(sender.sent.map((s) => s.text.slice(-6))).toEqual([" (1/4)", " (2/4)", " (3/4)", " (4/4)"]);
    for (const s of sender.sent) {
      expect(s.text.includes("🤖")).toBe(false);
      expect(s.text.length).toBeLessThanOrEqual(3000);
    }
    const firstSend = events.findIndex((e) => e.startsWith("send:"));
    for (const id of ["ID1", "ID2", "ID3", "ID4"]) {
      expect(events.indexOf(`ledger:${id}`)).toBeGreaterThanOrEqual(0);
      expect(events.indexOf(`ledger:${id}`)).toBeLessThan(firstSend);
      expect(ledger.has("5511900000000@s.whatsapp.net", id)).toBe(true);
    }
  });

  it("Given a reply that quotes an owner message, when it is split in parts, then only the first part carries the quote", async () => {
    const { sender, replies } = setup();
    await replies.reply({ runId: "r1", text: longText(), purpose: "reply", quotedMessageId: "OWNER1" });
    expect(sender.sent.length).toBeGreaterThan(1);
    expect(sender.sent.map((s) => s.quotedId)).toEqual([
      "OWNER1",
      ...Array(sender.sent.length - 1).fill(undefined),
    ]);
  });

  it("Given a reply without a quote, when sent, then no quote goes with it", async () => {
    const { sender, replies } = setup();
    await replies.reply({ runId: "r1", text: "hi", purpose: "reply" });
    expect(sender.sent[0]?.quotedId).toBeUndefined();
  });

  it("Given a long echo of a voice note, When it is split, Then every part is registered with the same voice note", async () => {
    const { ledger, replies } = setup();
    const result = await replies.reply({
      runId: null,
      text: longText(),
      purpose: "transcript_echo",
      sourceMessageId: "VOICE1",
    });

    expect(result.parts).toBe(4);
    expect([...ledger.sources.entries()]).toEqual(
      ["ID1", "ID2", "ID3", "ID4"].map((id) => [`5511900000000@s.whatsapp.net|${id}`, "VOICE1"]),
    );
  });

  it("Given a purpose when replying then the ledger keeps that purpose over the seam's re-registration", async () => {
    const { ledger, replies } = setup();
    await replies.reply({ runId: null, text: "aprovar?", purpose: "approval_request" });
    expect(ledger.entries.get("5511900000000@s.whatsapp.net|ID1")).toEqual({
      purpose: "approval_request",
      runId: null,
    });
  });

  it("Given the run id when replying then the ledger entry carries it", async () => {
    const { ledger, replies } = setup();
    await replies.reply({ runId: "run-7", text: "hi", purpose: "reply" });
    expect(ledger.entries.get("5511900000000@s.whatsapp.net|ID1")?.runId).toBe("run-7");
  });

  it("Given secrets in the text when replying then they are redacted, counted and audited without content", async () => {
    const { sender, audit, replies } = setup();
    const secret = `${"ghp" + "_"}${"Ab3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0eF3hJ6"}`;
    const result = await replies.reply({
      runId: "r1",
      text: `token ${secret} e password: hunter2hunter2`,
      purpose: "reply",
    });
    expect(result.redactions).toBe(2);
    expect(sender.sent[0]?.text).not.toContain(secret);
    expect(sender.sent[0]?.text).not.toContain("hunter2hunter2");
    expect(sender.sent[0]?.text).toContain("[redacted:github_token]");
    const event = audit.find((e) => e.type === "reply_redacted");
    expect(event).toMatchObject({ redactions: 2 });
    expect(JSON.stringify(audit)).not.toContain(secret);
  });

  it("Given blank text when replying then nothing is sent", async () => {
    const { sender, replies } = setup();
    expect(await replies.reply({ runId: null, text: "  ", purpose: "reply" })).toEqual({
      parts: 0,
      redactions: 0,
    });
    expect(sender.sent).toHaveLength(0);
  });

  it("Given a send failure when replying then the reply stays pending and is retried by the timer with the same ids", async () => {
    const { sender, clock, audit, replies } = setup();
    sender.failNextWith = new Error("boom");
    const result = await replies.reply({ runId: "r1", text: "hi", purpose: "reply" });
    expect(result.parts).toBe(1);
    expect(sender.sent).toHaveLength(0);
    expect(replies.pendingCount()).toBe(1);
    expect(audit).toContainEqual({ type: "reply_pending", runId: "r1", reason: "send_failed" });

    clock.advance(5_000);
    await replies.notifyConnected();
    expect(sender.sent).toHaveLength(1);
    expect(sender.sent[0]?.messageId).toBe("ID1");
    expect(replies.pendingCount()).toBe(0);
  });

  it("Given a ledger that throws while the retry timer drains, when the timer fires, then nothing is unhandled, it is audited and a later retry delivers", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const { sender, ledger, clock, audit, replies } = setup();
      sender.jid = null;
      await replies.reply({ runId: "r1", text: "hi", purpose: "reply" });
      sender.jid = "5511900000000@s.whatsapp.net";
      const register = ledger.register.bind(ledger);
      let broken = true;
      ledger.register = (entry) => {
        if (broken) throw new Error("SQLITE_BUSY");
        register(entry);
      };

      clock.advance(5_000);
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(unhandled).toEqual([]);
      expect(sender.sent).toHaveLength(0);
      expect(replies.pendingCount()).toBe(1);
      expect(audit).toContainEqual({ type: "reply_pending", runId: "r1", reason: "internal_error" });

      broken = false;
      clock.advance(5_000);
      await replies.notifyConnected();
      expect(sender.sent).toHaveLength(1);
      expect(replies.pendingCount()).toBe(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("Given a failure on part 2 of 3 when reconnecting then only the missing parts go out, in order, with the same ids", async () => {
    const { sender, replies } = setup();
    const text = Array.from({ length: 70 }, (_, i) => `P${i} ${"x".repeat(95)}`).join("\n\n");
    // Fails only on the second part: the fake sender fails the next send, so part 1 is let through first.
    const original = sender.sendSelfText.bind(sender);
    let calls = 0;
    sender.sendSelfText = async (input) => {
      calls++;
      if (calls === 2) throw new Error("boom");
      return original(input);
    };
    await replies.reply({ runId: "r1", text, purpose: "reply" });
    expect(sender.sent.map((s) => s.messageId)).toEqual(["ID1"]);
    expect(replies.pendingCount()).toBe(1);
    await replies.notifyConnected();
    expect(sender.sent.map((s) => s.messageId)).toEqual(["ID1", "ID2", "ID3"]);
  });

  it("Given the WhatsApp is disconnected when replying then it is held, nothing is registered, and sent after reconnect", async () => {
    const { sender, ledger, audit, replies } = setup();
    sender.jid = null;
    await replies.reply({ runId: "r1", text: "hi", purpose: "reply" });
    expect(sender.sent).toHaveLength(0);
    expect(ledger.entries.size).toBe(0);
    expect(audit).toContainEqual({ type: "reply_pending", runId: "r1", reason: "not_connected" });

    sender.jid = "5511900000000@s.whatsapp.net";
    await replies.notifyConnected();
    expect(sender.sent).toHaveLength(1);
    expect(ledger.entries.size).toBe(1);
  });

  it("Given a pending reply older than 10 minutes when retrying then it is dropped with an audit event", async () => {
    const { sender, clock, audit, replies } = setup();
    sender.jid = null;
    await replies.reply({ runId: "r1", text: "hi", purpose: "reply" });
    clock.advance(10 * 60_000 + 1);
    sender.jid = "5511900000000@s.whatsapp.net";
    await replies.notifyConnected();
    expect(sender.sent).toHaveLength(0);
    expect(replies.pendingCount()).toBe(0);
    expect(audit).toContainEqual({ type: "reply_dropped", runId: "r1", reason: "expired", unsentParts: 1 });
  });

  it("Given a pending reply within 10 minutes when reconnecting then it is still sent", async () => {
    const { sender, clock, replies } = setup();
    sender.jid = null;
    await replies.reply({ runId: "r1", text: "hi", purpose: "reply" });
    clock.advance(9 * 60_000);
    sender.jid = "5511900000000@s.whatsapp.net";
    await replies.notifyConnected();
    expect(sender.sent).toHaveLength(1);
  });

  it("Given a pending reply when a new one arrives then order is preserved", async () => {
    const { sender, replies } = setup();
    sender.failNextWith = new Error("boom");
    await replies.reply({ runId: "a", text: "primeira", purpose: "reply" });
    await replies.reply({ runId: "b", text: "segunda", purpose: "reply" });
    expect(sender.sent.map((s) => s.text)).toEqual(["primeira", "segunda"]);
  });

  it("Given more replies than the per-minute limit when replying then the excess waits and goes out after the window", async () => {
    const { sender, clock, audit, replies } = setup({ repliesPerMinute: 2 });
    for (const t of ["um", "dois", "tres"]) await replies.reply({ runId: null, text: t, purpose: "reply" });
    expect(sender.sent.map((s) => s.text)).toEqual(["um", "dois"]);
    expect(replies.pendingCount()).toBe(1);
    expect(audit).toContainEqual({ type: "reply_pending", runId: null, reason: "rate_limited" });

    clock.advance(60_000);
    await replies.notifyConnected();
    expect(sender.sent.map((s) => s.text)).toEqual(["um", "dois", "tres"]);
  });

  it("Given a multi-part reply when limiting then it counts as one reply, not one per part", async () => {
    const { sender, replies } = setup({ repliesPerMinute: 1 });
    await replies.reply({ runId: null, text: longText(), purpose: "reply" });
    expect(sender.sent).toHaveLength(4);
    expect(replies.pendingCount()).toBe(0);
  });

  it("Given a custom prefix when replying then it is used and counted in the part budget", async () => {
    const { sender, replies } = setup({ prefix: "[bot] " });
    await replies.reply({ runId: null, text: longText(), purpose: "reply" });
    for (const s of sender.sent) {
      expect(s.text.startsWith("[bot] ")).toBe(true);
      expect(s.text.length).toBeLessThanOrEqual(3000);
    }
  });
});

describe("createReplySender pacing", () => {
  const pacedSetup = (random = 0, extra: Record<string, unknown> = {}) => {
    const typing: string[] = [];
    const base = setup({
      pacing: { random: () => random, setTyping: (s) => void typing.push(s), ...extra },
    });
    return { ...base, typing };
  };
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 200; i++) await Promise.resolve();
  };

  it("Given pacing when replying then composing comes first and nothing is sent before the delay", async () => {
    const { sender, clock, typing, replies } = pacedSetup(0);
    const done = replies.reply({ runId: "r1", text: "hi", purpose: "reply" });
    await flush();
    expect(typing).toEqual(["composing"]);
    expect(sender.sent).toHaveLength(0);
    clock.advance(999);
    await flush();
    expect(sender.sent).toHaveLength(0);
    clock.advance(100);
    await done;
    expect(sender.sent).toHaveLength(1);
    expect(typing).toEqual(["composing", "paused"]);
  });

  it("Given the RNG at its extremes when replying then the delay stays within 1.0 to 3.5 s", async () => {
    for (const [random, text, lo, hi] of [
      [0, "hi", 1013, 1013],
      [0.999999, "hi", 2262, 2262],
      [0.999999, "x".repeat(400), 3500, 3500],
    ] as const) {
      const { sender, clock, replies } = pacedSetup(random);
      const done = replies.reply({ runId: "r1", text, purpose: "reply" });
      await flush();
      clock.advance(lo - 1);
      await flush();
      expect(sender.sent).toHaveLength(0);
      clock.advance(hi - lo + 1);
      await done;
      expect(sender.sent).toHaveLength(1);
    }
  });

  it("Given two replies of different purposes when replying then the second waits the minimum gap after the first", async () => {
    const { sender, clock, replies } = pacedSetup(0);
    const first = replies.reply({ runId: "r1", text: "um", purpose: "reply" });
    await flush();
    clock.advance(1100);
    await first;
    const sentAt = clock.now();
    const second = replies.reply({ runId: "r2", text: "dois", purpose: "approval_request" });
    await flush();
    clock.advance(2999);
    await flush();
    clock.advance(1);
    await flush();
    clock.advance(1012);
    await flush();
    expect(sender.sent).toHaveLength(1);
    clock.advance(30);
    await second;
    expect(sender.sent).toHaveLength(2);
    expect(clock.now() - sentAt).toBeGreaterThanOrEqual(4000);
  });

  it("Given two replies of the same run and purpose within 5 s when replying then one message carries both", async () => {
    const { sender, clock, replies } = pacedSetup(0);
    const a = replies.reply({ runId: "r1", text: "primeiro", purpose: "reply" });
    await flush();
    clock.advance(500);
    const b = replies.reply({ runId: "r1", text: "segundo", purpose: "reply" });
    await flush();
    clock.advance(1100);
    await Promise.all([a, b]);
    expect(sender.sent).toHaveLength(1);
    expect(sender.sent[0]?.text).toContain("primeiro");
    expect(sender.sent[0]?.text).toContain("segundo");
  });

  it("Given the echoes of two different voice notes within 5 s, When they are sent, Then each stays its own message and every part keeps its own voice note", async () => {
    const { sender, clock, replies, ledger } = pacedSetup(0, { minGapMs: 0 });
    const a = replies.reply({
      runId: null,
      text: "Got the audio: um",
      purpose: "transcript_echo",
      sourceMessageId: "V1",
    });
    await flush();
    clock.advance(500);
    const b = replies.reply({
      runId: null,
      text: "Got the audio: dois",
      purpose: "transcript_echo",
      sourceMessageId: "V2",
    });
    await flush();
    let settled = false;
    void Promise.all([a, b]).then(() => {
      settled = true;
    });
    for (let step = 0; step < 50 && !settled; step++) {
      clock.advance(1000);
      await flush();
    }

    expect(sender.sent.map((s) => s.text)).toEqual(["Got the audio: um", "Got the audio: dois"]);
    expect([...ledger.sources.values()]).toEqual(["V1", "V2"]);
  });

  it("Given a reply more than 5 s after the previous one when replying then they are separate messages", async () => {
    const { sender, clock, replies } = pacedSetup(0, { minGapMs: 0 });
    const a = replies.reply({ runId: "r1", text: "primeiro", purpose: "reply" });
    await flush();
    clock.advance(1100);
    await a;
    clock.advance(6000);
    const b = replies.reply({ runId: "r1", text: "segundo", purpose: "reply" });
    await flush();
    clock.advance(1100);
    await b;
    expect(sender.sent.map((s) => s.text)).toEqual(["primeiro", "segundo"]);
  });

  it("Given the same text twice within 10 minutes when replying then the second is suppressed, and sent again after", async () => {
    const { sender, clock, replies } = pacedSetup(0, { minGapMs: 0 });
    const a = replies.reply({ runId: "r1", text: "Posso mandar?", purpose: "approval_request" });
    await flush();
    clock.advance(1100);
    await a;
    clock.advance(9 * 60_000);
    expect(await replies.reply({ runId: "r2", text: "Posso mandar?", purpose: "approval_request" })).toEqual({
      parts: 0,
      redactions: 0,
    });
    expect(sender.sent).toHaveLength(1);
    clock.advance(61_000);
    const c = replies.reply({ runId: "r3", text: "Posso mandar?", purpose: "approval_request" });
    await flush();
    clock.advance(1100);
    await c;
    expect(sender.sent).toHaveLength(2);
  });

  it("Given a typing failure when replying then the reply still goes out", async () => {
    const { sender, clock, replies } = pacedSetup(0, {
      setTyping: () => Promise.reject(new Error("boom")),
    });
    const done = replies.reply({ runId: "r1", text: "hi", purpose: "reply" });
    await flush();
    clock.advance(1100);
    await done;
    expect(sender.sent).toHaveLength(1);
  });
});
