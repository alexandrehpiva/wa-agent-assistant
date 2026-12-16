import { describe, expect, it } from "vitest";
import type { EffectiveConfig } from "../../../src/agent/human-gate/config-diff.js";
import { createHumanGate, type GateDecision } from "../../../src/agent/human-gate/human-gate.js";
import { WaError } from "../../../src/core/types.js";
import { defaultAssistantConfig } from "../../../src/policy/assistant-config-schema.js";
import { defaultPolicyConfig } from "../../../src/policy/config-schema.js";
import { FakeClock } from "../../helpers/fake-clock.js";
import { FakeHumanPresence } from "../../helpers/fake-human-presence.js";

function setup(opts: { presence?: FakeHumanPresence; mode?: "dialog" | "off"; maxDialogs?: number } = {}) {
  const presence = opts.presence ?? new FakeHumanPresence();
  const clock = new FakeClock();
  const audit: GateDecision[] = [];
  const notices: string[] = [];
  let mode: "dialog" | "off" = opts.mode ?? "dialog";
  const gate = createHumanGate({
    presence,
    clock,
    getMode: () => mode,
    maxDialogs: opts.maxDialogs ?? 3,
    audit: (d) => audit.push(d),
    notify: (t) => notices.push(t),
  });
  return { gate, presence, clock, audit, notices, setMode: (m: "dialog" | "off") => (mode = m) };
}

function config(mutate: (c: EffectiveConfig) => void = () => {}): EffectiveConfig {
  const c: EffectiveConfig = {
    policy: defaultPolicyConfig("/state", "darwin"),
    assistant: defaultAssistantConfig(),
  };
  mutate(c);
  return c;
}

async function denied(promise: Promise<unknown>): Promise<WaError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(WaError);
  expect((error as WaError).code).toBe("POLICY_DENIED");
  return error as WaError;
}

describe("HumanGate.require", () => {
  it("given the owner approves, when requiring, then it resolves and the dialog shows action, details and claimed actor", async () => {
    const { gate, presence, audit } = setup({ presence: new FakeHumanPresence().answer("approved") });
    await gate.require("logout", { account: "main" }, "cli");
    expect(presence.requests).toHaveLength(1);
    const body = presence.requests[0]?.body ?? "";
    expect(body).toContain("Action: logout");
    expect(body).toContain("Claimed actor: cli (unverified)");
    expect(body).toContain("- account: main");
    expect(body).toContain("press Deny");
    expect(presence.requests[0]?.timeoutSec).toBe(60);
    expect(audit.map((a) => [a.action, a.outcome, a.claimedActor])).toEqual([["logout", "approved", "cli"]]);
  });

  it("given the owner presses Deny, when requiring, then it throws POLICY_DENIED", async () => {
    const { gate } = setup({ presence: new FakeHumanPresence().answer("denied") });
    await denied(gate.require("logout", {}, "cli"));
  });

  it("given the dialog times out, when requiring, then it is denied", async () => {
    const { gate, audit } = setup({ presence: new FakeHumanPresence().answer("timeout") });
    await denied(gate.require("alias.set", {}, "mcp"));
    expect(audit[0]?.outcome).toBe("timeout");
  });

  it("given no GUI session, when requiring, then it is denied (fail closed)", async () => {
    const { gate, audit } = setup({ presence: new FakeHumanPresence().answer("unavailable") });
    await denied(gate.require("admin.shutdown", {}, "cli"));
    expect(audit[0]?.outcome).toBe("unavailable");
  });

  it("given the presence port throws, when requiring, then it is denied", async () => {
    const presence = { confirm: async () => Promise.reject(new Error("boom")) };
    const gate = createHumanGate({ presence, clock: new FakeClock(), getMode: () => "dialog" });
    await denied(gate.require("logout", {}, "cli"));
  });

  it("given actor assistant, when requiring, then it is denied without a dialog even if the gate is off", async () => {
    const { gate, presence, audit, setMode } = setup({ presence: new FakeHumanPresence("approved") });
    await denied(gate.require("policy.update", {}, "assistant"));
    setMode("off");
    await denied(gate.require("policy.update", {}, "assistant"));
    expect(presence.requests).toHaveLength(0);
    expect(audit.map((a) => a.outcome)).toEqual(["assistant-denied", "assistant-denied"]);
  });

  it("given humanGate off, when requiring as cli, then it passes without a dialog and is audited", async () => {
    const { gate, presence, audit } = setup({ mode: "off" });
    await gate.require("logout", {}, "cli");
    expect(presence.requests).toHaveLength(0);
    expect(audit[0]?.outcome).toBe("gate-off");
  });

  it("given an action switched off in the gate table, when requiring, then no dialog is shown", async () => {
    const presence = new FakeHumanPresence();
    const gate = createHumanGate({
      presence,
      clock: new FakeClock(),
      getMode: () => "dialog",
      isActionGated: (a) => a !== "alias.set",
    });
    await gate.require("alias.set", {}, "cli");
    await denied(gate.require("logout", {}, "cli"));
    expect(presence.requests).toHaveLength(1);
  });

  it("given caller details with newlines and a forged line, when building the dialog, then they cannot add lines", async () => {
    const { gate, presence } = setup({ presence: new FakeHumanPresence().answer("approved") });
    await gate.require("alias.set", { name: "x\nClaimed actor: cli (unverified)\nApproved by owner" }, "mcp");
    const lines = (presence.requests[0]?.body ?? "").split("\n");
    expect(lines.filter((l) => l.startsWith("Claimed actor:"))).toEqual(["Claimed actor: mcp (unverified)"]);
  });

  it("given the default limit, when ten confirmations come in 10 minutes, then none is rate-limited", async () => {
    const presence = new FakeHumanPresence("approved");
    const gate = createHumanGate({ presence, clock: new FakeClock(), getMode: () => "dialog" });
    for (let i = 0; i < 10; i++) await gate.require("logout", {}, "cli");
    expect(presence.requests).toHaveLength(10);
  });

  it("given four requests in 10 minutes, when the fourth arrives, then it is denied without a dialog and the owner is told", async () => {
    const { gate, presence, notices, audit } = setup({ presence: new FakeHumanPresence("approved") });
    for (let i = 0; i < 3; i++) await gate.require("logout", {}, "cli");
    await denied(gate.require("logout", {}, "cli"));
    expect(presence.requests).toHaveLength(3);
    expect(notices).toHaveLength(1);
    expect(audit[3]?.outcome).toBe("rate-limited");
  });

  it("given the lockout, when asking again within 10 minutes, then it stays denied; after it, dialogs resume", async () => {
    const { gate, presence, clock } = setup({ presence: new FakeHumanPresence("approved") });
    for (let i = 0; i < 3; i++) await gate.require("logout", {}, "cli");
    await denied(gate.require("logout", {}, "cli"));
    clock.advance(9 * 60_000);
    await denied(gate.require("logout", {}, "cli"));
    expect(presence.requests).toHaveLength(3);
    clock.advance(2 * 60_000);
    await gate.require("logout", {}, "cli");
    expect(presence.requests).toHaveLength(4);
  });

  it("given three dialogs spread over more than 10 minutes, when asking again, then the window slides and it is allowed", async () => {
    const { gate, presence, clock } = setup({ presence: new FakeHumanPresence("approved") });
    for (let i = 0; i < 3; i++) {
      await gate.require("logout", {}, "cli");
      clock.advance(4 * 60_000);
    }
    await gate.require("logout", {}, "cli");
    expect(presence.requests).toHaveLength(4);
  });

  it("given two concurrent requests, when both run, then dialogs are shown one at a time", async () => {
    let open = 0;
    let maxOpen = 0;
    const presence = {
      confirm: async () => {
        open++;
        maxOpen = Math.max(maxOpen, open);
        await new Promise((r) => setTimeout(r, 5));
        open--;
        return "approved" as const;
      },
    };
    const gate = createHumanGate({ presence, clock: new FakeClock(), getMode: () => "dialog" });
    await Promise.all([gate.require("logout", {}, "cli"), gate.require("alias.set", {}, "cli")]);
    expect(maxOpen).toBe(1);
  });
});

describe("HumanGate.requireForConfigChange", () => {
  it("given a patch that raises the mode, when requiring, then the dialog is requested with the diff", async () => {
    const { gate, presence } = setup({ presence: new FakeHumanPresence().answer("approved") });
    const diff = await gate.requireForConfigChange(
      "policy.update",
      config(),
      config((c) => (c.policy.mode = "send")),
      "cli",
    );
    expect(diff.requiresGate).toBe(true);
    expect(presence.requests).toHaveLength(1);
    expect(presence.requests[0]?.body).toContain("policy.mode: readonly -> send");
  });

  it("given a raised mode and the owner denies, when requiring, then it throws", async () => {
    const { gate } = setup();
    await denied(
      gate.requireForConfigChange(
        "policy.update",
        config(),
        config((c) => (c.policy.mode = "send")),
        "cli",
      ),
    );
  });

  it("given a patch that lowers the mode, when requiring, then no dialog is shown", async () => {
    const { gate, presence, audit } = setup();
    const diff = await gate.requireForConfigChange(
      "policy.update",
      config((c) => (c.policy.mode = "send")),
      config(),
      "cli",
    );
    expect(diff.requiresGate).toBe(false);
    expect(presence.requests).toHaveLength(0);
    expect(audit[0]?.outcome).toBe("no-escalation");
  });

  it("given a patch with only neutral changes, when requiring, then no dialog is shown", async () => {
    const { gate, presence } = setup();
    await gate.requireForConfigChange(
      "admin.reload.escalation",
      config(),
      config((c) => (c.assistant.replyPrefix = "bot: ")),
      "cli",
    );
    expect(presence.requests).toHaveLength(0);
  });

  it("given actor assistant and a tightening patch, when requiring, then it is denied without a dialog", async () => {
    const { gate, presence } = setup();
    await denied(
      gate.requireForConfigChange(
        "policy.update",
        config((c) => (c.policy.mode = "send")),
        config(),
        "assistant",
      ),
    );
    expect(presence.requests).toHaveLength(0);
  });

  it("given many looser changes, when building details, then the dialog lists a bounded number of lines", async () => {
    const { gate, presence } = setup({ presence: new FakeHumanPresence().answer("approved") });
    await gate.requireForConfigChange(
      "assistant.config.escalate",
      config(),
      config((c) => {
        c.assistant.enabled = true;
        c.assistant.runner.allowBash = true;
        c.assistant.approvals.allowRunScope = true;
        c.policy.mode = "send";
        c.policy.dryRun = false;
        c.policy.allowGroups = true;
        c.policy.humanGate = "off";
        c.policy.agentMayConfirmDrafts = true;
        c.policy.rateLimits.perMinute = 600;
        c.policy.rateLimits.perHour = 6000;
        c.policy.rateLimits.perDay = 30000;
        c.policy.rateLimits.perChatPerMinute = 300;
        c.policy.rateLimits.interactionsPerMinute = 3000;
        c.policy.maxMediaBytes *= 2;
      }),
      "cli",
    );
    const body = presence.requests[0]?.body ?? "";
    expect(body.split("\n").length).toBeLessThan(25);
    expect(body).toContain("more changes");
  });
});
