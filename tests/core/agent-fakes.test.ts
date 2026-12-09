import { describe, expect, it } from "vitest";
import { FakeClock } from "../helpers/fake-clock.js";
import { FakeLedger, FakeSelfSender } from "../helpers/fake-self-sender.js";

describe("FakeClock", () => {
  it("given timers, when advancing, then they fire in order, cancelled ones never fire and new ones created inside fire too", () => {
    const clock = new FakeClock(1000);
    const fired: string[] = [];
    clock.setTimer(() => fired.push("b"), 200);
    clock.setTimer(() => fired.push("a"), 100);
    const cancel = clock.setTimer(() => fired.push("never"), 150);
    cancel();
    clock.setTimer(() => {
      fired.push("c");
      clock.setTimer(() => fired.push("d"), 50);
    }, 120);
    clock.advance(99);
    expect(fired).toEqual([]);
    clock.advance(1000);
    expect(fired).toEqual(["a", "c", "d", "b"]);
    expect(clock.now()).toBe(2099);
    expect(clock.pendingTimers).toBe(0);
  });
});

describe("FakeSelfSender", () => {
  it("given a ledger, when sending, then the ledger entry precedes the send on the shared timeline", async () => {
    const events: string[] = [];
    const ledger = new FakeLedger(events);
    const sender = new FakeSelfSender(ledger, events);
    const result = await sender.sendSelfText({ text: "🤖 hi", messageId: "ID1", purpose: "notice" });
    expect(events).toEqual(["ledger:ID1", "send:ID1"]);
    expect(result.id).toBe("ID1");
    expect(ledger.has(sender.selfJid() ?? "", "ID1")).toBe(true);
    expect(sender.sent[0]).toMatchObject({ text: "🤖 hi", purpose: "notice" });
  });

  it("given failNextWith, when sending, then only the next send fails and the id stays in the ledger", async () => {
    const ledger = new FakeLedger();
    const sender = new FakeSelfSender(ledger);
    sender.failNextWith = new Error("offline");
    await expect(sender.sendSelfText({ text: "x", messageId: "ID2" })).rejects.toThrow("offline");
    expect(ledger.has(sender.selfJid() ?? "", "ID2")).toBe(true);
    await expect(sender.sendSelfText({ text: "y", messageId: "ID3" })).resolves.toMatchObject({ id: "ID3" });
  });
});
