import { describe, expect, it } from "vitest";
import { counterAt, hotp } from "../../src/secrets/totp.js";
import { type GateRequestEvent, MemoryTotpStateStore, TotpGate } from "../../src/secrets/totp-gate.js";
import { FakeClock } from "../helpers/fake-clock.js";
import { FakeSeedKeychain } from "../helpers/fake-keychain.js";

const SEED = Buffer.from("synthetic-seed-0001!!", "ascii").subarray(0, 20);

function setup() {
  const clock = new FakeClock(1_800_000_015_000);
  const gate = new TotpGate({
    keychain: new FakeSeedKeychain(SEED),
    store: new MemoryTotpStateStore(),
    clock: () => clock.now(),
  });
  gate.markEnrolled(clock.now(), 0);
  const events: GateRequestEvent[] = [];
  const stop = gate.observe((event) => events.push(event));
  return { clock, gate, events, stop };
}

describe("TotpGate.observe", () => {
  it("reports a request opening, then closing as accepted when the right code arrives", () => {
    const { clock, gate, events } = setup();
    gate.openRequest({ id: "R1", validUntil: clock.now() + 60_000 });
    gate.submitSync({ proposalId: null, code: hotp(SEED, counterAt(clock.now())), at: clock.now() });
    expect(events).toEqual([
      { phase: "opened", id: "R1", validUntil: clock.now() + 60_000 },
      { phase: "closed", id: "R1", reason: "accepted" },
    ]);
  });

  it("reports a replaced request as superseded, and a cancelled one as cancelled", () => {
    const { clock, gate, events } = setup();
    gate.openRequest({ id: "A", validUntil: clock.now() + 60_000 });
    gate.openRequest({ id: "B", validUntil: clock.now() + 60_000 });
    gate.cancelRequest("B");
    expect(events.map((e) => `${e.phase}:${e.id}:${e.phase === "closed" ? e.reason : ""}`)).toEqual([
      "opened:A:",
      "closed:A:superseded",
      "opened:B:",
      "closed:B:cancelled",
    ]);
  });

  it("reports an expired request once, when it is next looked at", () => {
    const { clock, gate, events } = setup();
    gate.openRequest({ id: "R1", validUntil: clock.now() + 1000 });
    clock.advance(2000);
    expect(gate.pendingRequest()).toBeNull();
    expect(gate.pendingRequest()).toBeNull();
    expect(events.filter((e) => e.phase === "closed")).toEqual([
      { phase: "closed", id: "R1", reason: "expired" },
    ]);
  });

  it("keeps working when a listener throws, and stops after the listener is removed", () => {
    const { clock, gate, events, stop } = setup();
    gate.observe(() => {
      throw new Error("listener failed");
    });
    expect(() => gate.openRequest({ id: "R1", validUntil: clock.now() + 1000 })).not.toThrow();
    expect(gate.pendingRequest()?.id).toBe("R1");
    stop();
    gate.cancelRequest("R1");
    expect(events).toHaveLength(1);
  });

  it("never carries a code in any event", () => {
    const { clock, gate, events } = setup();
    gate.openRequest({ id: "R1", validUntil: clock.now() + 60_000 });
    const code = hotp(SEED, counterAt(clock.now()));
    gate.submitSync({ proposalId: null, code, at: clock.now() });
    expect(JSON.stringify(events)).not.toContain(code);
  });
});
