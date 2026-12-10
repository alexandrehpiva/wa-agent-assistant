import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { NO_TERMINAL_REQUESTER } from "../../src/agent/human-gate/index.js";
import { TOTP_STATE_SQL } from "../../src/core/totp-state.js";
import { createGateAuthenticator, GateCodeBridge, type GateCodePorts } from "../../src/daemon/gate-code.js";
import { counterAt, hotp } from "../../src/secrets/totp.js";
import { SqliteTotpStateStore } from "../../src/secrets/totp-gate.js";
import { FakeSeedKeychain } from "../helpers/fake-keychain.js";

const SEED = Buffer.from("gate-bridge-seed-0001", "ascii");

function ports() {
  const sent: string[] = [];
  const opened: { id: string; validUntil: number }[] = [];
  const cancelled: string[] = [];
  let pending: { id: string; validUntil: number } | null = null;
  const value: GateCodePorts = {
    gate: {
      openRequest: (r) => {
        opened.push(r);
        pending = r;
        return { superseded: null };
      },
      cancelRequest: (id) => {
        cancelled.push(id);
        if (pending?.id === id) pending = null;
        return true;
      },
      pendingRequest: () => pending,
    },
    sendToOwner: async (text) => void sent.push(text),
  };
  return { value, sent, opened, cancelled, setPending: (p: typeof pending) => (pending = p) };
}

function bridge(now = () => 1_000) {
  const timers: { fn: () => void; ms: number; cancelled: boolean }[] = [];
  const b = new GateCodeBridge({
    now,
    newId: () => "abc12345",
    setTimer: (fn, ms) => {
      const t = { fn, ms, cancelled: false };
      timers.push(t);
      return {
        cancel: () => {
          t.cancelled = true;
        },
      };
    },
  });
  return { b, timers };
}

describe("GateCodeBridge", () => {
  it("Given the assistant is not running, When asking, Then it is unavailable", async () => {
    const { b } = bridge();

    expect(await b.askOwner({ action: "admin.shutdown", words: "desligar" })).toBe("unavailable");
  });

  it("Given a bound bridge, When asking, Then the owner gets a plain ask with the words and a gate request opens for 10 minutes", async () => {
    const p = ports();
    const { b } = bridge();
    b.bind(p.value);

    const answer = b.askOwner({ action: "admin.reload.escalation", words: "change the session mode" });
    await new Promise((r) => setTimeout(r, 0));

    expect(p.opened).toEqual([{ id: "gate.admin.reload.escalation:abc12345", validUntil: 1_000 + 600_000 }]);
    expect(p.sent[0]).toContain("change the session mode");
    expect(p.sent[0]).toMatch(/authenticator/);
    expect(p.sent[0]).not.toMatch(/[–—«»]|🤖/);
    await b.onCodeResult({ requestId: p.opened[0]?.id ?? null, outcome: "accepted" });
    expect(await answer).toBe("approved");
  });

  it("Given a pending ask, When the same action asks again, Then it joins the same request (one per action)", async () => {
    const p = ports();
    const { b } = bridge();
    b.bind(p.value);

    const first = b.askOwner({ action: "admin.shutdown", words: "desligar" });
    const second = b.askOwner({ action: "admin.shutdown", words: "desligar" });
    await new Promise((r) => setTimeout(r, 0));
    await b.onCodeResult({ requestId: p.opened[0]?.id ?? null, outcome: "accepted" });

    expect(p.opened).toHaveLength(1);
    expect(await first).toBe("approved");
    expect(await second).toBe("approved");
  });

  it("Given a pending ask for an action, When the same action asks with a different change, Then it is busy and does not receive the first one's approval", async () => {
    const p = ports();
    const { b } = bridge();
    b.bind(p.value);

    const first = b.askOwner({ action: "policy.update", words: "liberar o contato A" });
    const other = await b.askOwner({ action: "policy.update", words: "liberar o contato B" });
    await new Promise((r) => setTimeout(r, 0));
    await b.onCodeResult({ requestId: p.opened[0]?.id ?? null, outcome: "accepted" });

    expect(other).toBe("busy");
    expect(await first).toBe("approved");
    expect(p.opened).toHaveLength(1);
  });

  it("Given another module has a code request pending, When asking, Then it is busy and nothing is replaced", async () => {
    const p = ports();
    const { b } = bridge();
    b.bind(p.value);
    p.setPending({ id: "unlock:1", validUntil: 9_999_999 });

    expect(await b.askOwner({ action: "admin.shutdown", words: "desligar" })).toBe("busy");
    expect(p.opened).toHaveLength(0);
  });

  it("Given a wrong code, When reported, Then the owner is told to retry and the ask stays open; a lock denies it", async () => {
    const p = ports();
    const { b } = bridge();
    b.bind(p.value);
    const answer = b.askOwner({ action: "admin.shutdown", words: "desligar" });
    await new Promise((r) => setTimeout(r, 0));
    const id = p.opened[0]?.id ?? null;

    await b.onCodeResult({ requestId: id, outcome: "wrong" });
    expect(p.sent).toHaveLength(2);
    expect(p.cancelled).toHaveLength(0);

    await b.onCodeResult({ requestId: id, outcome: "wrong", justLocked: true });
    expect(await answer).toBe("locked");
    expect(p.cancelled).toEqual([id]);
  });

  it("Given another module took the gate slot, When the bridge is told, Then the ask ends as superseded, not as the owner's refusal", async () => {
    const p = ports();
    const { b } = bridge();
    b.bind(p.value);
    const answer = b.askOwner({ action: "admin.shutdown", words: "desligar" });
    await new Promise((r) => setTimeout(r, 0));

    expect(b.dropSuperseded(p.opened[0]?.id ?? "")).toBe(true);

    expect(await answer).toBe("superseded");
  });

  it("Given the owner cancels, When everything is cancelled, Then the ask ends as denied", async () => {
    const p = ports();
    const { b } = bridge();
    b.bind(p.value);
    const answer = b.askOwner({ action: "admin.shutdown", words: "desligar" });
    await new Promise((r) => setTimeout(r, 0));

    b.cancelAll();

    expect(await answer).toBe("denied");
  });

  it("Given nobody answers, When the validity passes, Then the ask times out and the request is cancelled", async () => {
    const p = ports();
    const { b, timers } = bridge();
    b.bind(p.value);
    const answer = b.askOwner({ action: "admin.shutdown", words: "desligar" });
    await new Promise((r) => setTimeout(r, 0));

    timers[0]?.fn();

    expect(await answer).toBe("timeout");
    expect(timers[0]?.ms).toBe(600_000);
    expect(p.cancelled).toHaveLength(1);
  });

  it("Given a result for a request that is not the gate's, When reported, Then the bridge ignores it", async () => {
    const { b } = bridge();

    expect(await b.onCodeResult({ requestId: "unlock:9", outcome: "accepted" })).toBe(false);
  });

  it("Given the assistant stops, When unbinding, Then pending asks are denied as unavailable", async () => {
    const p = ports();
    const { b } = bridge();
    b.bind(p.value);
    const answer = b.askOwner({ action: "admin.shutdown", words: "desligar" });
    await new Promise((r) => setTimeout(r, 0));

    b.bind(null);

    expect(await answer).toBe("unavailable");
  });

  it("Given an ask from a command without a terminal, When it is sent, Then the owner reads who asked, the whole change and what to do if it was not him", async () => {
    const p = ports();
    const { b } = bridge();
    b.bind(p.value);
    const words =
      "add the number +55 11 90000-9999 (Alice, name saved in your contacts) to the list of who can receive messages sent by the agent";

    const answer = b.askOwner({ action: "policy.update", words, requester: NO_TERMINAL_REQUESTER() });
    await new Promise((r) => setTimeout(r, 0));

    expect(p.sent[0]).toBe(
      `Unlock request made by ${NO_TERMINAL_REQUESTER()}.\n\n` +
        `What changes: ${words}.\n\n` +
        "Only send the 6-digit code from your authenticator app if you made this request and this is exactly it. It is valid for 10 minutes. If you do not recognize the request, do not reply: it expires on its own and nothing changes.",
    );
    expect(p.sent[0]).not.toMatch(/[–—«»]|🤖/);
    await b.onCodeResult({ requestId: p.opened[0]?.id ?? null, outcome: "wrong" });
    expect(p.cancelled).toEqual([]);
    await b.onCodeResult({ requestId: p.opened[0]?.id ?? null, outcome: "accepted" });
    expect(await answer).toBe("approved");
  });

  it("Given a long list of changes, When asking, Then the words reach the owner whole (no cut at 160 characters)", async () => {
    const p = ports();
    const { b } = bridge();
    b.bind(p.value);
    const words = `add ${"the number +55 11 90000-0000 (no name saved in your contacts), ".repeat(4)}to the list`;

    void b.askOwner({ action: "policy.update", words, requester: NO_TERMINAL_REQUESTER() });
    await new Promise((r) => setTimeout(r, 0));

    expect(p.sent[0]).toContain(words.trim());
    b.cancelAll();
  });
});

describe("terminal verification", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function authenticator(enrolled: boolean) {
    dir = mkdtempSync(join(tmpdir(), "wa-gate-code-"));
    const db = new DatabaseSync(join(dir, "agent.sqlite"));
    db.exec(TOTP_STATE_SQL);
    if (enrolled) {
      new SqliteTotpStateStore(db).save({
        lastCounter: 0,
        failedCount: 0,
        lockedUntil: null,
        lockouts24h: 0,
        lockoutWindowStart: null,
        enrolledAt: 1,
        lastOkAt: null,
      });
    }
    db.close();
    return createGateAuthenticator({
      stateDir: dir,
      keychain: new FakeSeedKeychain(SEED),
      bridge: new GateCodeBridge(),
    });
  }

  it("Given an enrolled authenticator, When the right code comes, Then it is approved once and a replay is refused", async () => {
    const a = authenticator(true);
    const code = hotp(SEED, counterAt(Date.now()));

    expect(await a.verifyTerminalCode(code)).toBe("approved");
    expect(await a.verifyTerminalCode(code)).toBe("replayed");
  });

  it("Given five wrong codes, When they come, Then the gate locks and even the right code is refused", async () => {
    const a = authenticator(true);

    for (let i = 0; i < 5; i += 1) expect(await a.verifyTerminalCode("000000")).toBe("wrong");

    expect(await a.verifyTerminalCode(hotp(SEED, counterAt(Date.now())))).toBe("locked");
  });

  it("Given no enrollment, When a code comes, Then it is not enrolled", async () => {
    const a = authenticator(false);

    expect(await a.verifyTerminalCode(hotp(SEED, counterAt(Date.now())))).toBe("not_enrolled");
  });

  it("Given no agent.sqlite, When a code comes, Then it is not enrolled", async () => {
    dir = mkdtempSync(join(tmpdir(), "wa-gate-code-"));
    const a = createGateAuthenticator({
      stateDir: dir,
      keychain: new FakeSeedKeychain(SEED),
      bridge: new GateCodeBridge(),
    });

    expect(await a.verifyTerminalCode("123456")).toBe("not_enrolled");
  });
});
