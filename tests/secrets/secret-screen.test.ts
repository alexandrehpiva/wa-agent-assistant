import { describe, expect, it } from "vitest";
import type { Message } from "../../src/core/types.js";
import {
  type CodeIntakeEvent,
  extractCodeCandidates,
  isLoneCode,
  pureCandidate,
  TotpSecretScreen,
} from "../../src/secrets/secret-screen.js";
import { counterAt, hotp } from "../../src/secrets/totp.js";
import { MemoryTotpStateStore, TotpGate } from "../../src/secrets/totp-gate.js";
import type { InboundSecretScreen } from "../../src/service/wa-service.js";
import { FakeClock } from "../helpers/fake-clock.js";
import { FakeSeedKeychain } from "../helpers/fake-keychain.js";

const SEED = Buffer.from("synthetic-seed-0002!!", "ascii").subarray(0, 20);
const SELF = "5511900000000@s.whatsapp.net";
const OTHER = "5511911111111@s.whatsapp.net";
const START = 1_800_000_015_000;

let idCounter = 0;
function msg(text: string | null, over: Partial<Omit<Message, "seq">> = {}): Omit<Message, "seq"> {
  idCounter += 1;
  return {
    id: `M${idCounter}`,
    chatJid: SELF,
    senderJid: SELF,
    senderName: null,
    fromMe: true,
    timestamp: START,
    kind: "text",
    text,
    quotedMessageId: null,
    forwarded: false,
    media: null,
    starred: false,
    edited: false,
    deleted: false,
    reactions: {},
    ...over,
  };
}

function rig(options: { pending?: boolean; enrolled?: boolean } = {}) {
  const clock = new FakeClock(START);
  const keychain = new FakeSeedKeychain(SEED);
  const gate = new TotpGate({ keychain, store: new MemoryTotpStateStore(), clock: () => clock.now() });
  if (options.enrolled !== false) gate.markEnrolled(clock.now(), 0);
  if (options.pending !== false) gate.openRequest({ id: "REQ1", validUntil: clock.now() + 10 * 60_000 });
  const events: CodeIntakeEvent[] = [];
  const screen = new TotpSecretScreen({ gate, clock: () => clock.now(), onResult: (e) => events.push(e) });
  const valid = (delta = 0) => hotp(SEED, counterAt(clock.now()) + delta);
  return { clock, keychain, gate, screen, events, valid };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("candidate extraction", () => {
  it.each([
    ["483920", ["483920"]],
    ["483 920", ["483920"]],
    ["48 39 20", ["483920"]],
    ["483-920", ["483920"]],
    ["483\u00a0920", ["483920"]],
    ["483\u202f920", ["483920"]],
    ["483.920", ["483920"]],
    ["the code is 483920", ["483920"]],
    ["password 1234567 no", []],
    ["tenho 12345 reais", []],
    ["a 111111 e a 222222", ["111111", "222222"]],
    ["day 22 11 26 was good", ["221126"]],
    ["no number", []],
  ])("given %j, when extracting groups, then %j", (text, expected) => {
    expect(extractCodeCandidates(text).sort()).toEqual([...expected].sort());
  });

  it.each([
    ["483920", "483920"],
    ["483 920", "483920"],
    ["48 39 20", "483920"],
    ["it is 483920", "483920"],
    ["the code is 483920", "483920"],
    ["the code is 483920.", "483920"],
    ["483920!", "483920"],
    ["250 936", "250936"],
    ["250-936", "250936"],
    ["250.936", "250936"],
    ["250\u00a0936", "250936"],
    ["250\u202f936", "250936"],
    ["250 - 936", "250936"],
    ["250 abc 936", null],
    ["the code that is here on my phone right now is 483920", null],
    ["call me 483920 early tomorrow please", null],
    ["4839201", null],
    ["483920 e 111111", null],
    ["hi", null],
  ])("given %j, when checking for a pure candidate, then %j", (text, expected) => {
    expect(pureCandidate(text)).toBe(expected);
  });
});

describe("isLoneCode", () => {
  it.each([
    ["250 936", true],
    ["250-936", true],
    ["250.936", true],
    ["250\u00a0936", true],
    ["250936", true],
    ["1234", true],
    ["1234567890", true],
    ["KQE 250 936", true],
    ["KQE: 250936", true],
    ["kqe 250936", true],
    ["250 936.", true],
    ["123", false],
    ["12345678901", false],
    ["my code is 250 936", false],
    ["KQE ok 250936", false],
    ["250 936 e 111 111", false],
    ["250936 thanks", false],
    ["hi", false],
    ["", false],
  ])("Given %j, When checking if it is only a code, Then %j", (text, expected) => {
    expect(isLoneCode(text)).toBe(expected);
  });
});

describe("TotpSecretScreen (owner decision 9.1)", () => {
  it("given a pending request, when the owner sends 'the code is <valid>', then the message is claimed before storage and the gate accepts", async () => {
    const r = rig();
    const m = msg(`the code is ${r.valid()}`);
    const out = r.screen.partition([m], SELF);
    expect(out.pass).toEqual([]);
    expect(out.claimed).toEqual([{ chatJid: SELF, id: m.id }]);
    await flush();
    expect(r.events).toEqual([
      expect.objectContaining({ outcome: "accepted", requestId: "REQ1", messageId: m.id }),
    ]);
    expect(r.gate.pendingRequest()).toBeNull();
  });

  it.each([
    (c: string) => c,
    (c: string) => `${c.slice(0, 3)} ${c.slice(3)}`,
    (c: string) => `${c.slice(0, 2)} ${c.slice(2, 4)} ${c.slice(4)}`,
  ])(
    "given the three accepted digit shapes, when sent alone, then each is claimed and accepted",
    async (shape) => {
      const r = rig();
      const out = r.screen.partition([msg(shape(r.valid()))], SELF);
      expect(out.claimed).toHaveLength(1);
      await flush();
      expect(r.events[0]?.outcome).toBe("accepted");
    },
  );

  it("given a longer sentence containing a valid code, when it arrives, then the whole message is claimed and nothing passes", async () => {
    const r = rig();
    const text = `hold on, let me look at my phone here, the number that showed up just now was ${r.valid()} and then I will explain better`;
    const out = r.screen.partition([msg(text), msg("bom dia")], SELF);
    expect(out.claimed).toHaveLength(1);
    expect(out.pass.map((m) => m.text)).toEqual(["bom dia"]);
    await flush();
    expect(r.events[0]?.outcome).toBe("accepted");
  });

  it("given a sentence with six digits that do not validate, when it arrives, then it is ordinary chat and the attempt counter is unchanged", async () => {
    const r = rig();
    const m = msg("my order was number 123456 and I wanted to know if it has arrived yet please");
    const out = r.screen.partition([m], SELF);
    expect(out.pass).toEqual([m]);
    expect(out.claimed).toEqual([]);
    await flush();
    expect(r.events).toEqual([]);
    expect(r.gate.status().failedCount).toBe(0);
  });

  it("given a message that is purely six wrong digits, when it arrives, then it is claimed and counted as one failed attempt", async () => {
    const r = rig();
    const out = r.screen.partition([msg("000000")], SELF);
    expect(out.claimed).toHaveLength(1);
    await flush();
    expect(r.events[0]).toMatchObject({ outcome: "wrong", attemptsLeft: 4 });
    expect(r.gate.status().failedCount).toBe(1);
  });

  it("given a forwarded message that is purely six wrong digits, when it arrives, then it is ordinary chat and does not count as a failed attempt", async () => {
    const r = rig();
    const m = msg("000000", { forwarded: true });
    const out = r.screen.partition([m], SELF);
    expect(out.pass).toEqual([m]);
    expect(out.claimed).toEqual([]);
    await flush();
    expect(r.events).toEqual([]);
    expect(r.gate.status().failedCount).toBe(0);
  });

  it("given a forwarded message carrying the valid code, when it arrives, then it is still accepted as before", async () => {
    const r = rig();
    const out = r.screen.partition([msg(r.valid(), { forwarded: true })], SELF);
    expect(out.claimed).toHaveLength(1);
    await flush();
    expect(r.events[0]?.outcome).toBe("accepted");
  });

  it("given no pending request, when the owner sends a valid-looking code, then it is ordinary chat and the seed is never read", () => {
    const r = rig({ pending: false });
    const m = msg(r.valid());
    const out = r.screen.partition([m], SELF);
    expect(out.pass).toEqual([m]);
    expect(out.claimed).toEqual([]);
    expect(r.keychain.readSeedCalls).toBe(0);
  });

  it("given a request past its validity, when a valid code arrives, then it is ordinary chat", () => {
    const r = rig();
    r.clock.advance(11 * 60_000);
    const m = msg(r.valid());
    expect(r.screen.partition([m], SELF).pass).toEqual([m]);
  });

  it("given a pending request, when the code is typed in another chat, by someone else or as non-text, then it is untouched", () => {
    const r = rig();
    const code = r.valid();
    const other = msg(code, { chatJid: OTHER });
    const incomingFromThem = msg(code, { fromMe: false });
    const image = msg(code, { kind: "image" });
    const noText = msg(null);
    const out = r.screen.partition([other, incomingFromThem, image, noText], SELF);
    expect(out.pass).toHaveLength(4);
    expect(out.claimed).toEqual([]);
    expect(r.screen.partition([msg(code)], null).claimed).toEqual([]);
  });

  it("given a locked gate, when a valid code and a wrong pure code arrive, then both are scrubbed, evaluated as locked and not counted", async () => {
    const r = rig();
    for (let i = 0; i < 5; i++) r.gate.submitSync({ proposalId: null, code: "000000", at: r.clock.now() });
    const out = r.screen.partition([msg(r.valid()), msg("111111")], SELF);
    expect(out.claimed).toHaveLength(2);
    await flush();
    expect(r.events.map((e) => e.outcome)).toEqual(["locked", "locked"]);
    expect(r.gate.status().failedCount).toBe(0);
  });

  it("given a replayed valid code, when it arrives in a sentence, then it is still scrubbed and the owner is told it was already used", async () => {
    const r = rig();
    r.screen.partition([msg(r.valid())], SELF);
    r.gate.openRequest({ id: "REQ2", validUntil: r.clock.now() + 60_000 });
    const out = r.screen.partition([msg(`de novo ${r.valid()} pode ser?`)], SELF);
    expect(out.claimed).toHaveLength(1);
    await flush();
    expect(r.events[1]?.outcome).toBe("replayed");
  });

  it("given an unreadable Keychain, when a message carries a six-digit group, then it fails closed and is claimed", async () => {
    const r = rig();
    r.keychain.failReads = true;
    const out = r.screen.partition([msg("the order 123456 shipped"), msg("no numbers")], SELF);
    expect(out.claimed).toHaveLength(1);
    expect(out.pass.map((m) => m.text)).toEqual(["no numbers"]);
    await flush();
    expect(r.events[0]?.outcome).toBe("unavailable");
  });

  it("given not enrolled, when pure digits arrive, then they are claimed with a not_enrolled outcome", async () => {
    const r = rig({ enrolled: false });
    r.screen.partition([msg("123456")], SELF);
    await flush();
    expect(r.events[0]?.outcome).toBe("not_enrolled");
  });

  it("given an edit that turns an old message into a valid code, when checked, then it is claimed without consuming the code", () => {
    const r = rig();
    expect(r.screen.claimsUpdate({ chatJid: SELF, id: "X", text: `it is ${r.valid()}` }, SELF)).toBe(true);
    expect(r.gate.pendingRequest()).not.toBeNull();
    expect(r.screen.claimsUpdate({ chatJid: SELF, id: "X", text: "123456" }, SELF)).toBe(false);
    expect(r.screen.claimsUpdate({ chatJid: OTHER, id: "X", text: r.valid() }, SELF)).toBe(false);
  });

  it("given a throwing result consumer, when a code is claimed, then the screen does not throw", async () => {
    const r = rig();
    const screen = new TotpSecretScreen({
      gate: r.gate,
      clock: () => r.clock.now(),
      onResult: () => {
        throw new Error("boom");
      },
    });
    expect(() => screen.partition([msg(r.valid())], SELF)).not.toThrow();
    await flush();
  });

  it("given the screen, when typed against the V0b service interface, then it is assignable (structural port)", () => {
    const r = rig();
    const asPort: InboundSecretScreen = r.screen;
    expect(asPort.partition([msg("hi")], SELF).pass).toHaveLength(1);
  });
});
