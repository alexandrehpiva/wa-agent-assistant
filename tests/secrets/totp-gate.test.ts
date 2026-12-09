import { beforeEach, describe, expect, it } from "vitest";
import { SqliteAgentStore } from "../../src/agent/store/agent-store.js";
import { counterAt, generateSeed, hotp } from "../../src/secrets/totp.js";
import {
  LOCK_MS,
  LOCKED_UNTIL_UNLOCK,
  MemoryTotpStateStore,
  SqliteTotpStateStore,
  TotpGate,
} from "../../src/secrets/totp-gate.js";
import { FakeClock } from "../helpers/fake-clock.js";
import { FakeSeedKeychain } from "../helpers/fake-keychain.js";

const SEED = Buffer.from("synthetic-seed-0001!!", "ascii").subarray(0, 20);
const START = 1_800_000_015_000;

function setup(options: { enrolled?: boolean } = {}) {
  const clock = new FakeClock(START);
  const keychain = new FakeSeedKeychain(SEED);
  const store = new MemoryTotpStateStore();
  const gate = new TotpGate({ keychain, store, clock: () => clock.now() });
  if (options.enrolled !== false) gate.markEnrolled(clock.now(), 0);
  const codeAt = (delta = 0) => hotp(SEED, counterAt(clock.now()) + delta);
  const open = (id = "REQ1", ttlMs = 10 * 60_000) =>
    gate.openRequest({ id, validUntil: clock.now() + ttlMs });
  return { clock, keychain, store, gate, codeAt, open };
}

describe("TotpGate", () => {
  let t: ReturnType<typeof setup>;
  beforeEach(() => {
    t = setup();
  });

  it("given a pending request and the current code, when submitted, then it is accepted and the request is consumed", async () => {
    t.open();
    const result = await t.gate.submit({ proposalId: "REQ1", code: t.codeAt(), at: t.clock.now() });
    expect(result).toMatchObject({ outcome: "accepted", requestId: "REQ1" });
    expect(t.gate.pendingRequest()).toBeNull();
    expect(t.gate.status().lastOkAt).toBe(t.clock.now());
  });

  it("given an accepted code, when the same code is sent again for a new request, then it is replayed and refused", () => {
    t.open("A");
    t.gate.submitSync({ proposalId: null, code: t.codeAt(), at: t.clock.now() });
    t.open("B");
    const again = t.gate.submitSync({ proposalId: null, code: t.codeAt(), at: t.clock.now() });
    expect(again.outcome).toBe("replayed");
    expect(t.gate.pendingRequest()?.id).toBe("B");
  });

  it("given a code of a later step accepted, when a code of an earlier step arrives, then it is refused as a replay", () => {
    t.open("A");
    expect(t.gate.submitSync({ proposalId: null, code: t.codeAt(1), at: t.clock.now() }).outcome).toBe(
      "accepted",
    );
    t.open("B");
    expect(t.gate.submitSync({ proposalId: null, code: t.codeAt(0), at: t.clock.now() }).outcome).toBe(
      "replayed",
    );
  });

  it("given a replay, when counted, then it does not count as a wrong attempt", () => {
    t.open("A");
    t.gate.submitSync({ proposalId: null, code: t.codeAt(), at: t.clock.now() });
    for (let i = 0; i < 8; i++) {
      t.open(`R${i}`);
      expect(t.gate.submitSync({ proposalId: null, code: t.codeAt(), at: t.clock.now() }).outcome).toBe(
        "replayed",
      );
    }
    expect(t.gate.status().failedCount).toBe(0);
    expect(t.gate.isLocked()).toBe(false);
  });

  it("given codes one step off either side, when submitted in later steps, then they are accepted within the window", () => {
    t.open();
    expect(t.gate.submitSync({ proposalId: null, code: t.codeAt(-1), at: t.clock.now() }).outcome).toBe(
      "accepted",
    );
  });

  it("given a code two steps away, when submitted, then it is wrong", () => {
    t.open();
    const r = t.gate.submitSync({ proposalId: null, code: t.codeAt(2), at: t.clock.now() });
    expect(r).toMatchObject({ outcome: "wrong", failedCount: 1, attemptsLeft: 4 });
  });

  it("given 5 wrong codes in a row, when the fifth arrives, then it locks for 15 minutes and the correct code is refused and not counted", () => {
    t.open();
    let last = t.gate.submitSync({ proposalId: null, code: "000000", at: t.clock.now() });
    for (let i = 1; i < 5; i++)
      last = t.gate.submitSync({ proposalId: null, code: "000000", at: t.clock.now() });
    expect(last).toMatchObject({ outcome: "wrong", justLocked: true, lockedUntil: t.clock.now() + LOCK_MS });
    expect(t.gate.isLocked()).toBe(true);
    const during = t.gate.submitSync({ proposalId: null, code: t.codeAt(), at: t.clock.now() });
    expect(during.outcome).toBe("locked");
    expect(t.gate.status().failedCount).toBe(0);
    expect(t.gate.pendingRequest()).not.toBeNull();
  });

  it("given a lock that expired, when a correct code arrives, then it is accepted with all 5 attempts back", () => {
    t.open("A", 60 * 60_000);
    for (let i = 0; i < 5; i++) t.gate.submitSync({ proposalId: null, code: "000000", at: t.clock.now() });
    t.clock.advance(LOCK_MS + 1);
    expect(t.gate.submitSync({ proposalId: null, code: t.codeAt(), at: t.clock.now() }).outcome).toBe(
      "accepted",
    );
  });

  it("given 3 lockouts within 24 hours, when the last lock would expire, then it stays locked until unlock", () => {
    t.open("A", 48 * 60 * 60_000);
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 5; i++) t.gate.submitSync({ proposalId: null, code: "000000", at: t.clock.now() });
      t.clock.advance(LOCK_MS + 1);
    }
    expect(t.store.load().lockedUntil).toBe(LOCKED_UNTIL_UNLOCK);
    expect(t.gate.isLocked()).toBe(true);
    t.gate.unlock();
    expect(t.gate.isLocked()).toBe(false);
    expect(t.gate.submitSync({ proposalId: null, code: t.codeAt(), at: t.clock.now() }).outcome).toBe(
      "accepted",
    );
  });

  it("given a request past its own validity, when a code arrives, then it is expired and the request is gone", () => {
    t.open("A", 60_000);
    t.clock.advance(61_000);
    expect(t.gate.pendingRequest()).toBeNull();
    const r = t.gate.submitSync({ proposalId: null, code: t.codeAt(), at: t.clock.now() });
    expect(r.outcome).toBe("no_request");
  });

  it("given a request that expires between the check and the submit, when submitted, then the outcome is expired", () => {
    t.open("A", 60_000);
    const r = t.gate.submitSync({ proposalId: null, code: t.codeAt(), at: t.clock.now() + 61_000 });
    expect(r).toMatchObject({ outcome: "expired", requestId: "A" });
  });

  it("given a second request, when opened, then it supersedes the first and the old id no longer matches", () => {
    t.open("OLD");
    expect(t.open("NEW").superseded).toBe("OLD");
    const stale = t.gate.submitSync({ proposalId: "OLD", code: t.codeAt(), at: t.clock.now() });
    expect(stale.outcome).toBe("no_request");
    expect(t.gate.pendingRequest()?.id).toBe("NEW");
  });

  it("given no seed enrolled, when a code arrives, then not_enrolled and nothing is counted", () => {
    const fresh = setup({ enrolled: false });
    fresh.open();
    expect(
      fresh.gate.submitSync({ proposalId: null, code: fresh.codeAt(), at: fresh.clock.now() }).outcome,
    ).toBe("not_enrolled");
    expect(fresh.gate.status().failedCount).toBe(0);
  });

  it("given an unreadable Keychain, when a code arrives, then unavailable (fail closed) and nothing is counted", () => {
    t.open();
    t.keychain.failReads = true;
    expect(t.gate.submitSync({ proposalId: null, code: t.codeAt(), at: t.clock.now() }).outcome).toBe(
      "unavailable",
    );
    expect(t.gate.windowMatch(t.codeAt())).toBe("unavailable");
    expect(t.gate.status().failedCount).toBe(0);
  });

  it("given a malformed code, when submitted, then malformed and not counted", () => {
    t.open();
    expect(t.gate.submitSync({ proposalId: null, code: "12 34", at: t.clock.now() }).outcome).toBe(
      "malformed",
    );
    expect(t.gate.status().failedCount).toBe(0);
  });

  it("given the confirmation code of setup, when it is sent as a request answer, then it is a replay", () => {
    const confirmed = counterAt(t.clock.now());
    t.gate.markEnrolled(t.clock.now(), confirmed);
    t.open();
    expect(t.gate.submitSync({ proposalId: null, code: t.codeAt(), at: t.clock.now() }).outcome).toBe(
      "replayed",
    );
  });

  it("given the CLI path, when a code is verified, then the same lock and replay rules apply without a request", async () => {
    expect((await t.gate.verifyCli(t.codeAt(), t.clock.now())).outcome).toBe("accepted");
    expect((await t.gate.verifyCli(t.codeAt(), t.clock.now())).outcome).toBe("replayed");
  });

  it("given windowMatch, when a valid code is tested, then nothing is consumed or counted", () => {
    t.open();
    expect(t.gate.windowMatch(t.codeAt())).toBe("valid");
    expect(t.gate.windowMatch("000000")).toBe("invalid");
    expect(t.gate.status().failedCount).toBe(0);
    expect(t.store.load().lastCounter).toBe(0);
  });

  it("given the seed read per validation, when several codes are tested, then the gate never caches it", () => {
    t.open();
    const before = t.keychain.readSeedCalls;
    t.gate.windowMatch("000000");
    t.gate.windowMatch("000000");
    expect(t.keychain.readSeedCalls - before).toBe(2);
  });
});

describe("SqliteTotpStateStore over the V0a agent_totp_state table", () => {
  it("given the migration table, when state is saved and loaded, then only counters survive and the row is single", () => {
    const agentStore = new SqliteAgentStore({ path: ":memory:" });
    const db = agentStore.db;
    const store = new SqliteTotpStateStore(db);
    const seed = generateSeed();
    const gate = new TotpGate({ keychain: new FakeSeedKeychain(seed), store, clock: () => START });
    gate.markEnrolled(START, 7);
    gate.openRequest({ id: "R", validUntil: START + 1000 });
    expect(gate.submitSync({ proposalId: null, code: "000000", at: START }).outcome).toBe("wrong");
    expect(store.load()).toMatchObject({ lastCounter: 7, failedCount: 1, enrolledAt: START });
    expect((db.prepare("SELECT COUNT(*) AS n FROM agent_totp_state").get() as { n: number }).n).toBe(1);
    const columns = db.prepare("PRAGMA table_info(agent_totp_state)").all() as { name: string }[];
    expect(columns.map((c) => c.name)).not.toContain("seed");
    agentStore.close();
  });
});
