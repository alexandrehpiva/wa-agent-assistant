/**
 * The Settings service with scripted ports: the 10-minute expiry, replacement of a held change, stale confirmations,
 * the order of the checks and what is written when. The real-daemon behavior is in `daemon-settings.test.ts`.
 */
import { CONFIRMATION_TTL_MINUTES } from "@wa-agent/contracts";
import { describe, expect, it } from "vitest";
import { serviceHarness } from "./service-harness.js";

const RUNS = "assistant.limits.runsPerHour";
const REPLIES = "assistant.limits.repliesPerMinute";
const MIN = 60_000;

describe("held loosening: expiry, replacement and staleness", () => {
  it("Given a held loosening, When the confirmation is used after 10 minutes, Then it expired: nothing is applied and the code is not even checked", async () => {
    const h = serviceHarness();
    const { version } = await h.service.get();
    const held = await h.service.propose({ expectedVersion: version, changes: { [RUNS]: 40 } });
    expect(held.pending?.expiresAt).toBe(h.clock.now() + CONFIRMATION_TTL_MINUTES * MIN);

    h.clock.advance(CONFIRMATION_TTL_MINUTES * MIN);

    await expect(
      h.service.confirm({ confirmationId: held.pending?.confirmationId ?? "", code: "123456" }),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      details: { reason: "confirmation_expired" },
    });
    expect(h.codes).toEqual([]);
    expect(h.commits).toEqual([]);
  });

  it("Given a held loosening, When the confirmation comes one second before the end, Then it is still valid", async () => {
    const h = serviceHarness();
    const { version } = await h.service.get();
    const held = await h.service.propose({ expectedVersion: version, changes: { [RUNS]: 40 } });

    h.clock.advance(CONFIRMATION_TTL_MINUTES * MIN - 1000);
    const done = await h.service.confirm({
      confirmationId: held.pending?.confirmationId ?? "",
      code: "123456",
    });

    expect(done.applied).toEqual([RUNS]);
    expect(h.commits).toHaveLength(1);
    expect(h.commits[0]).toMatchObject({
      confirmedWithCode: true,
      changes: [{ key: RUNS, from: 20, to: 40 }],
    });
  });

  it("Given a held loosening, When a new proposal that also loosens arrives, Then the new one replaces it and the old confirmation no longer works", async () => {
    const h = serviceHarness();
    const { version } = await h.service.get();
    const first = await h.service.propose({ expectedVersion: version, changes: { [RUNS]: 40 } });
    const second = await h.service.propose({ expectedVersion: version, changes: { [REPLIES]: 30 } });

    await expect(
      h.service.confirm({ confirmationId: first.pending?.confirmationId ?? "", code: "123456" }),
    ).rejects.toMatchObject({
      details: { reason: "confirmation_unknown" },
    });
    expect(second.pending?.loosening.map((item) => item.key)).toEqual([REPLIES]);
    expect(h.commits).toEqual([]);
  });

  it("Given a held loosening, When the approved value moves before the code, Then the confirmation is stale and applies nothing", async () => {
    const h = serviceHarness();
    const { version } = await h.service.get();
    const held = await h.service.propose({ expectedVersion: version, changes: { [RUNS]: 40 } });
    await h.service.propose({ expectedVersion: version, changes: { [RUNS]: 15 } });

    await expect(
      h.service.confirm({ confirmationId: held.pending?.confirmationId ?? "", code: "123456" }),
    ).rejects.toMatchObject({
      details: { reason: "version_conflict" },
    });
    expect(h.codes).toEqual([]);
    expect(h.state.approved.assistant.limits.runsPerHour).toBe(15);
  });

  it("Given a held loosening, When the approved value already reached the proposed one by another way, Then it is stale, not applied twice", async () => {
    const h = serviceHarness();
    const { version } = await h.service.get();
    const held = await h.service.propose({ expectedVersion: version, changes: { [RUNS]: 40 } });
    h.state.approved = {
      policy: h.state.approved.policy,
      assistant: {
        ...h.state.approved.assistant,
        limits: { ...h.state.approved.assistant.limits, runsPerHour: 40 },
      },
    };

    await expect(
      h.service.confirm({ confirmationId: held.pending?.confirmationId ?? "", code: "123456" }),
    ).rejects.toMatchObject({
      details: { reason: "version_conflict" },
    });
    expect(h.commits).toEqual([]);
  });
});

describe("the code checks", () => {
  it("Given a wrong code, When confirming, Then the attempts left come from the gate and the held change survives for the next try", async () => {
    const h = serviceHarness();
    h.verdicts.splice(0, h.verdicts.length, "wrong", "approved");
    h.gate.attemptsLeft = 4;
    const { version } = await h.service.get();
    const held = await h.service.propose({ expectedVersion: version, changes: { [RUNS]: 40 } });
    const id = held.pending?.confirmationId ?? "";

    await expect(h.service.confirm({ confirmationId: id, code: "000000" })).rejects.toMatchObject({
      code: "POLICY_DENIED",
      details: { reason: "gate_denied", attemptsLeft: 4 },
    });
    expect(h.commits).toEqual([]);
    expect((await h.service.confirm({ confirmationId: id, code: "123456" })).applied).toEqual([RUNS]);
  });

  it("Given a locked gate, When confirming, Then it is rate limited with the seconds to wait", async () => {
    const h = serviceHarness();
    h.verdicts.splice(0, h.verdicts.length, "locked");
    h.gate.attemptsLeft = 0;
    h.gate.lockedUntil = h.clock.now() + 90_000;
    const { version } = await h.service.get();
    const held = await h.service.propose({ expectedVersion: version, changes: { [RUNS]: 40 } });

    await expect(
      h.service.confirm({ confirmationId: held.pending?.confirmationId ?? "", code: "123456" }),
    ).rejects.toMatchObject({
      code: "RATE_LIMITED",
      details: { reason: "gate_locked", attemptsLeft: 0, retryAfterSec: 90 },
    });
    expect(h.commits).toEqual([]);
  });

  it("Given the gate cannot check codes, When confirming, Then it is refused as unavailable", async () => {
    const h = serviceHarness();
    h.verdicts.splice(0, h.verdicts.length, "not_enrolled");
    const { version } = await h.service.get();
    const held = await h.service.propose({ expectedVersion: version, changes: { [RUNS]: 40 } });

    await expect(
      h.service.confirm({ confirmationId: held.pending?.confirmationId ?? "", code: "123456" }),
    ).rejects.toMatchObject({
      details: { reason: "gate_unavailable" },
    });
    expect(h.commits).toEqual([]);
  });

  it("Given a tightening in the proposal, When it is applied, Then the gate is never asked for a code", async () => {
    const h = serviceHarness();
    const { version } = await h.service.get();

    const out = await h.service.propose({ expectedVersion: version, changes: { [RUNS]: 10 } });

    expect(out).toEqual({ applied: [RUNS], pending: null });
    expect(h.codes).toEqual([]);
    expect(h.commits[0]).toMatchObject({ confirmedWithCode: false });
  });
});

describe("what a proposal does and does not do", () => {
  it("Given a request equal to the current values, When proposed, Then nothing is written and nothing is held", async () => {
    const h = serviceHarness();
    const { version } = await h.service.get();

    const out = await h.service.propose({ expectedVersion: version, changes: { [RUNS]: 20 } });

    expect(out).toEqual({ applied: [], pending: null });
    expect(h.commits).toEqual([]);
  });

  it("Given null (back to the default), When proposed for a key whose default is above the current value, Then it loosens and waits for the code", async () => {
    const h = serviceHarness({ limits: { runsPerHour: 5 } });
    const { version } = await h.service.get();

    const out = await h.service.propose({ expectedVersion: version, changes: { [RUNS]: null } });

    expect(out.applied).toEqual([]);
    expect(out.pending?.loosening).toEqual([{ key: RUNS, from: 5, to: 20 }]);
  });

  it("Given the version, When an unrelated part of the configuration changes, Then the version stays; when a registered key changes, it moves", async () => {
    const h = serviceHarness();
    const a = (await h.service.get()).version;
    h.state.approved = {
      policy: h.state.approved.policy,
      assistant: { ...h.state.approved.assistant, replyPrefix: "[bot] " },
    };
    const b = (await h.service.get()).version;
    h.state.approved = {
      policy: h.state.approved.policy,
      assistant: {
        ...h.state.approved.assistant,
        limits: { ...h.state.approved.assistant.limits, runsPerHour: 19 },
      },
    };
    const c = (await h.service.get()).version;

    expect(b).toBe(a);
    expect(c).not.toBe(a);
    expect(a).toMatch(/^[0-9a-f]{32}$/);
  });

  it("Given an unreadable account manager, When reading the usage, Then the answer is available false with no accounts", async () => {
    const h = serviceHarness();

    expect(await h.service.accountUsage()).toEqual({ available: false, accounts: [] });
  });
});
