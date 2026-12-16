import { describe, expect, it } from "vitest";
import {
  DAEMON_RESTART_ACTION,
  DaemonRestartService,
  planDaemonRestart,
  RESTART_TEXT_SITUATIONS,
  type RestartPorts,
  renderRestartText,
  type TestsMarker,
} from "../../src/ops/daemon-restart.js";

const NOW = 1_800_000_000_000;
const BANNED = /totp|token|grant|otp|expired|approval|request #/i;
const CANARY = "CANARY-restart-secret";

function ports(
  over: Partial<{ marker: TestsMarker | null; busy: boolean; last: number | null }> = {},
): RestartPorts {
  const o = {
    marker: { status: "green", writtenAt: NOW - 60_000 } as TestsMarker | null,
    busy: false,
    last: null as number | null,
    ...over,
  };
  return { readTestsMarker: () => o.marker, runInFlight: () => o.busy, lastRestartAt: () => o.last };
}
const input = { launchdLabel: "com.example.wa-agent", uid: 501, platform: "darwin", now: NOW };

describe("planDaemonRestart", () => {
  it("given green tests, idle daemon and no recent restart, when planned, then it returns the kickstart argv list", async () => {
    expect(await planDaemonRestart(input, ports())).toEqual({
      ok: true,
      label: "com.example.wa-agent",
      argv: ["launchctl", "kickstart", "-k", "gui/501/com.example.wa-agent"],
    });
  });
  it.each([
    ["a shell-looking label", { launchdLabel: "x; rm -rf /" }, ports(), "invalid_label"],
    ["a non-mac platform", { platform: "linux" }, ports(), "unsupported_platform"],
    ["no marker", {}, ports({ marker: null }), "tests_not_green"],
    ["a red marker", {}, ports({ marker: { status: "red", writtenAt: NOW } }), "tests_not_green"],
    [
      "an old marker",
      {},
      ports({ marker: { status: "green", writtenAt: NOW - 7 * 3_600_000 } }),
      "tests_marker_stale",
    ],
    ["a run in flight", {}, ports({ busy: true }), "run_in_flight"],
    ["a restart 5 minutes ago", {}, ports({ last: NOW - 300_000 }), "rate_limited"],
  ])("given %s, when planned, then it refuses with %s", async (_n, over, p, reason) => {
    expect(await planDaemonRestart({ ...input, ...over }, p)).toEqual({ ok: false, reason });
  });
  it("given a restart 20 minutes ago, when planned, then the rate limit has passed", async () => {
    expect((await planDaemonRestart(input, ports({ last: NOW - 20 * 60_000 }))).ok).toBe(true);
  });
});

function harness(portOver: Parameters<typeof ports>[0] = {}) {
  const sent: string[] = [];
  const opened: { id: string; validUntil: number }[] = [];
  const cancelled: string[] = [];
  const spawned: (readonly string[])[] = [];
  const audits: object[] = [];
  const marks: number[] = [];
  const state = { now: NOW, n: 0, superseded: null as string | null };
  const supersededSeen: string[] = [];
  const p = ports(portOver);
  const service = new DaemonRestartService({
    gate: {
      openRequest: (r) => {
        opened.push(r);
        return { superseded: state.superseded };
      },
      cancelRequest: (id) => {
        cancelled.push(id);
        return true;
      },
    },
    codeTexts: { render: (_s, c) => `ask:${c.action}` },
    owner: { sendToOwner: async (t) => void sent.push(t) },
    ports: p,
    config: () => ({ launchdLabel: "com.example.wa-agent", uid: 501, platform: "darwin" }),
    runner: { spawnDetached: (argv) => void spawned.push(argv) },
    markRestart: (at) => void marks.push(at),
    audit: (e) => void audits.push(e),
    now: () => state.now,
    newId: () => `r${++state.n}`,
    onSuperseded: (id) => void supersededSeen.push(id),
  });
  return { supersededSeen, service, sent, opened, cancelled, spawned, audits, marks, state, p };
}
const ctx = { runTainted: false, ownerSelfChat: true };

describe("DaemonRestartService (fake ports)", () => {
  it("given a clean owner run, when requested, then the ask goes out, the gate opens with the daemon.restart request id and nothing is spawned", async () => {
    const h = harness();
    const r = await h.service.request(ctx);
    expect(r.status).toBe("asked");
    expect(h.opened[0]?.id.startsWith(`${DAEMON_RESTART_ACTION}:`)).toBe(true);
    expect(h.sent[0]).toContain("restart the assistant");
    expect(h.spawned).toEqual([]);
  });
  it("given the code accepted, when the intake event arrives, then the owner is told, the time is marked and the argv runs once", async () => {
    const h = harness();
    const r = await h.service.request(ctx);
    if (r.status !== "asked") throw new Error("expected asked");
    expect(await h.service.handleIntake({ requestId: r.requestId, outcome: "accepted" })).toBe("restarting");
    expect(h.spawned).toEqual([["launchctl", "kickstart", "-k", "gui/501/com.example.wa-agent"]]);
    expect(h.marks).toEqual([NOW]);
    expect(await h.service.handleIntake({ requestId: r.requestId, outcome: "accepted" })).toBe("ignored");
    expect(h.spawned).toHaveLength(1);
  });
  it("given a wrong, expired or foreign request id, when handled, then nothing is spawned", async () => {
    const h = harness();
    const r = await h.service.request(ctx);
    if (r.status !== "asked") throw new Error("expected asked");
    expect(await h.service.handleIntake({ requestId: r.requestId, outcome: "wrong" })).toBe("ignored");
    expect(await h.service.handleIntake({ requestId: "other:1", outcome: "accepted" })).toBe("ignored");
    expect(await h.service.handleIntake({ requestId: null, outcome: "accepted" })).toBe("ignored");
    expect(h.spawned).toEqual([]);
  });
  it("given a tainted run or a chat that is not the self-chat, when requested, then it is refused without asking", async () => {
    const h = harness();
    expect(await h.service.request({ runTainted: true, ownerSelfChat: true })).toEqual({
      status: "refused",
      reason: "run_tainted",
    });
    expect(await h.service.request({ runTainted: false, ownerSelfChat: false })).toEqual({
      status: "refused",
      reason: "not_owner_chat",
    });
    expect(h.opened).toEqual([]);
    expect(h.sent).toEqual([]);
  });
  it("given red tests at request time, when requested, then the owner gets a plain refusal and the gate stays closed", async () => {
    const h = harness({ marker: null });
    expect(await h.service.request(ctx)).toEqual({ status: "refused", reason: "tests_not_green" });
    expect(h.opened).toEqual([]);
    expect(h.sent).toHaveLength(1);
  });
  it("given a run that started while waiting for the code, when the code arrives, then the preflight is repeated and nothing is spawned", async () => {
    const h = harness();
    const r = await h.service.request(ctx);
    if (r.status !== "asked") throw new Error("expected asked");
    h.p.runInFlight = () => true;
    expect(await h.service.handleIntake({ requestId: r.requestId, outcome: "accepted" })).toBe("refused");
    expect(h.spawned).toEqual([]);
  });
  it("given a second request while one is pending, when requested, then it is refused", async () => {
    const h = harness();
    await h.service.request(ctx);
    expect(await h.service.request(ctx)).toEqual({ status: "refused", reason: "already_pending" });
  });
  it("given a pending request, when cancelled, then the gate is told and a late code does nothing", async () => {
    const h = harness();
    const r = await h.service.request(ctx);
    if (r.status !== "asked") throw new Error("expected asked");
    h.service.cancelPending();
    expect(h.cancelled).toEqual([r.requestId]);
    expect(await h.service.handleIntake({ requestId: r.requestId, outcome: "accepted" })).toBe("ignored");
  });
  it("given the gate handing our slot to another request, when dropped, then already_pending does not stick", async () => {
    const h = harness();
    const first = await h.service.request(ctx);
    if (first.status !== "asked") throw new Error("expected asked");
    expect(await h.service.request(ctx)).toEqual({ status: "refused", reason: "already_pending" });
    expect(h.service.dropSuperseded(first.requestId)).toBe(true);
    const again = await h.service.request(ctx);
    expect(again.status).toBe("asked");
    expect(h.service.dropSuperseded("other:1")).toBe(false);
  });
  it("given our request replacing another module's, when opened, then the superseded id is reported", async () => {
    const h = harness();
    h.state.superseded = "unlock-req-7";
    await h.service.request(ctx);
    expect(h.supersededSeen).toEqual(["unlock-req-7"]);
  });
  it("given a canary in the request flow, when audited, then audit entries carry only metadata", async () => {
    const h = harness();
    const r = await h.service.request(ctx);
    if (r.status !== "asked") throw new Error("expected asked");
    await h.service.handleIntake({ requestId: r.requestId, outcome: "accepted" });
    expect(JSON.stringify(h.audits)).not.toContain(CANARY);
    expect(
      h.audits.every((a) =>
        Object.keys(a).every((k) => ["action", "outcome", "reason", "requestId"].includes(k)),
      ),
    ).toBe(true);
  });
});

describe("restart owner texts", () => {
  it("given every situation and many ids, when rendered, then no banned word appears, text is deterministic and 5 phrasings exist", () => {
    for (const s of RESTART_TEXT_SITUATIONS) {
      const seen = new Set<string>();
      for (let i = 0; i < 80; i++) {
        const t = renderRestartText(s, `id-${i}`);
        expect(t).not.toMatch(BANNED);
        expect(renderRestartText(s, `id-${i}`)).toBe(t);
        seen.add(t);
      }
      expect(seen.size).toBeGreaterThanOrEqual(5);
    }
  });
});

describe("planDaemonRestart on Linux", () => {
  const linux = { ...input, platform: "linux" };
  const withUnit = (exists: boolean | undefined): RestartPorts => ({
    ...ports(),
    ...(exists === undefined ? {} : { systemdUnitExists: () => exists }),
  });

  it("Given Linux with the systemd unit installed, When planned, Then it returns the systemctl restart argv", async () => {
    expect(
      await planDaemonRestart({ ...linux, launchdLabel: "com.wa-agent-assistant.daemon" }, withUnit(true)),
    ).toEqual({
      ok: true,
      label: "com.wa-agent-assistant.daemon",
      argv: ["systemctl", "--user", "--no-block", "restart", "wa-agent-assistant-daemon"],
    });
  });

  it("Given Linux without the unit, or without the port, When planned, Then it is still unsupported_platform", async () => {
    expect(await planDaemonRestart(linux, withUnit(false))).toEqual({
      ok: false,
      reason: "unsupported_platform",
    });
    expect(await planDaemonRestart(linux, withUnit(undefined))).toEqual({
      ok: false,
      reason: "unsupported_platform",
    });
  });

  it("Given Linux with the unit, When the other checks fail, Then they still refuse (green tests, rate limit)", async () => {
    expect(await planDaemonRestart(linux, { ...withUnit(true), readTestsMarker: () => null })).toEqual({
      ok: false,
      reason: "tests_not_green",
    });
    expect(await planDaemonRestart(linux, { ...withUnit(true), lastRestartAt: () => NOW - 60_000 })).toEqual({
      ok: false,
      reason: "rate_limited",
    });
  });

  it("Given another platform, When planned even with the unit port, Then it is unsupported_platform", async () => {
    expect(await planDaemonRestart({ ...input, platform: "win32" }, withUnit(true))).toEqual({
      ok: false,
      reason: "unsupported_platform",
    });
  });
});
