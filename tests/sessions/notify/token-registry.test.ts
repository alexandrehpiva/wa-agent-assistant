import { describe, expect, it } from "vitest";
import { NotifyTokenRegistry } from "../../../src/sessions/notify/index.js";
import { FakeClock } from "../../helpers/fake-clock.js";
import { BINDING } from "./harness.js";

function registry(clock: FakeClock, generate?: () => string) {
  return new NotifyTokenRegistry({
    now: () => clock.now(),
    maxCalls: 3,
    graceMs: 60_000,
    ...(generate ? { generate } : {}),
  });
}

describe("notify token registry", () => {
  it("Given an issued token, when redeemed, then it resolves to its own delegation and session only", () => {
    const clock = new FakeClock();
    const reg = registry(clock);
    const a = reg.issue(BINDING);
    const b = reg.issue({ ...BINDING, delegationId: "dlg-2", sessionId: "sess-other" });
    const ra = reg.redeem(a);
    const rb = reg.redeem(b);
    expect(ra.ok && ra.binding.delegationId).toBe("dlg-1");
    expect(ra.ok && ra.binding.sessionId).toBe("sess-1111-2222");
    expect(rb.ok && rb.binding.sessionId).toBe("sess-other");
  });

  it("Given an unknown, empty or oversized token, when redeemed, then it is token_unknown", () => {
    const reg = registry(new FakeClock());
    reg.issue(BINDING);
    for (const bad of ["", "nope", "x".repeat(5000)]) {
      expect(reg.redeem(bad)).toEqual({ ok: false, reason: "token_unknown" });
    }
  });

  it("Given a token, when the 4th call comes, then it is denied as exhausted", () => {
    const reg = registry(new FakeClock());
    const token = reg.issue(BINDING);
    expect(reg.redeem(token).ok).toBe(true);
    expect(reg.redeem(token).ok).toBe(true);
    expect(reg.redeem(token).ok).toBe(true);
    expect(reg.redeem(token)).toMatchObject({ ok: false, reason: "token_exhausted" });
  });

  it("Given a run that ended, when inside the grace the final report passes, then after it the token is expired", () => {
    const clock = new FakeClock();
    const reg = registry(clock);
    const token = reg.issue(BINDING);
    reg.endRun(BINDING.delegationId);
    clock.advance(59_000);
    expect(reg.redeem(token).ok).toBe(true);
    clock.advance(2_000);
    expect(reg.redeem(token)).toMatchObject({ ok: false, reason: "token_expired" });
    expect(reg.liveCount).toBe(0);
  });

  it("Given a revoke with no grace, when redeemed, then it is expired at once", () => {
    const reg = registry(new FakeClock());
    const token = reg.issue(BINDING);
    reg.endRun(BINDING.delegationId, 0);
    expect(reg.redeem(token)).toMatchObject({ ok: false, reason: "token_expired" });
  });

  it("Given a live run with no time limit, when a long time passes, then the token still works (no wall clock)", () => {
    const clock = new FakeClock();
    const reg = registry(clock);
    const token = reg.issue(BINDING);
    clock.advance(6 * 3_600_000);
    expect(reg.redeem(token).ok).toBe(true);
  });

  it("Given the registry, when inspected, then no plaintext token is held (hash only)", () => {
    const reg = registry(new FakeClock(), () => "wn_PLAINTEXT-CANARY");
    reg.issue(BINDING);
    expect(JSON.stringify(reg, (_k, v) => (v instanceof Buffer ? v.toString("hex") : v))).not.toContain(
      "PLAINTEXT-CANARY",
    );
    const entries = Object.values(reg as unknown as Record<string, unknown>);
    expect(JSON.stringify(entries, (_k, v) => (v instanceof Map ? [...v.entries()] : v))).not.toContain(
      "PLAINTEXT-CANARY",
    );
  });
});
