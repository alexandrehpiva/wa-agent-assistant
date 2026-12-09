import { describe, expect, it } from "vitest";
import type { EffectiveConfig } from "../../../src/agent/human-gate/config-diff.js";
import { describeGateRequest } from "../../../src/agent/human-gate/gate-words.js";
import {
  createHumanGate,
  type GateAuthenticator,
  type GateDecision,
  type GateOwnerAsk,
  type TerminalCodeOutcome,
} from "../../../src/agent/human-gate/human-gate.js";
import { runWithGateCode } from "../../../src/agent/human-gate/terminal-code.js";
import { WaError } from "../../../src/core/types.js";
import { defaultAssistantConfig } from "../../../src/policy/assistant-config-schema.js";
import { defaultPolicyConfig } from "../../../src/policy/config-schema.js";
import { FakeClock } from "../../helpers/fake-clock.js";
import { FakeHumanPresence } from "../../helpers/fake-human-presence.js";

function setup(
  opts: {
    verdict?: TerminalCodeOutcome;
    ownerAnswer?: "approved" | "denied" | "timeout" | "unavailable" | "busy";
    macDialog?: boolean;
    authenticator?: boolean;
    mode?: "dialog" | "off";
    gated?: boolean;
  } = {},
) {
  const presence = new FakeHumanPresence().answer("approved");
  const audit: GateDecision[] = [];
  const codes: string[] = [];
  const asks: GateOwnerAsk[] = [];
  const authenticator: GateAuthenticator = {
    verifyTerminalCode: async (code) => {
      codes.push(code);
      return opts.verdict ?? "approved";
    },
    askOwner: async (request) => {
      asks.push(request);
      return opts.ownerAnswer ?? "approved";
    },
  };
  const gate = createHumanGate({
    presence,
    ...(opts.authenticator === false ? {} : { authenticator }),
    macDialog: () => opts.macDialog ?? false,
    clock: new FakeClock(),
    getMode: () => opts.mode ?? "dialog",
    ...(opts.gated === false ? { isActionGated: () => false } : {}),
    audit: (d) => audit.push(d),
  });
  return { gate, presence, audit, codes, asks };
}

/** The queue before (only the `~/.claude` account) and the one after, with a new account in the given folder. */
function newAccount(configDir = "/Users/me/claude-2"): {
  before: EffectiveConfig;
  after: EffectiveConfig;
} {
  const base = defaultAssistantConfig();
  const before: EffectiveConfig = { policy: defaultPolicyConfig("/state", "darwin"), assistant: base };
  const after: EffectiveConfig = {
    policy: before.policy,
    assistant: {
      ...base,
      backends: [
        ...base.backends,
        { id: "claude-2", kind: "claude-cli", configDir, classes: ["assistant-turn", "aux-no-tools"] },
      ],
    },
  };
  return { before, after };
}

function looser(): { before: EffectiveConfig; after: EffectiveConfig } {
  const base = defaultAssistantConfig();
  const before: EffectiveConfig = {
    policy: defaultPolicyConfig("/state", "darwin"),
    assistant: { ...base, sessions: { ...base.sessions, delegatedMode: "approve-each" } },
  };
  const after: EffectiveConfig = {
    policy: { ...before.policy, mode: "send" },
    assistant: {
      ...before.assistant,
      sessions: { ...before.assistant.sessions, delegatedMode: "auto" },
    },
  };
  return { before, after };
}

const failure = async (promise: Promise<unknown>): Promise<WaError> => {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(WaError);
  return error as WaError;
};

describe("human gate with the authenticator channel", () => {
  it("Given the popup is off, When the terminal call carries no code, Then it asks for the code and never shows a popup", async () => {
    const { gate, presence, audit } = setup();

    const error = await failure(gate.require("logout", {}, "cli"));

    expect(error.details).toMatchObject({ reason: "gate_code_required" });
    expect(presence.requests).toHaveLength(0);
    expect(audit.map((a) => a.outcome)).toEqual(["code-required"]);
  });

  it("Given the right code from the terminal, When requiring, Then it passes and the audit records approval", async () => {
    const { gate, codes, audit } = setup();

    await runWithGateCode("123456", () => gate.require("logout", {}, "cli"));

    expect(codes).toEqual(["123456"]);
    expect(audit.map((a) => a.outcome)).toEqual(["approved"]);
  });

  it.each([
    ["wrong", "code-wrong"],
    ["locked", "code-locked"],
    ["replayed", "code-wrong"],
  ] as const)(
    "Given a %s terminal code, When requiring, Then it is denied (%s)",
    async (verdict, outcome) => {
      const { gate, audit } = setup({ verdict });

      const error = await failure(runWithGateCode("123456", () => gate.require("logout", {}, "cli")));

      expect(error.code).toBe("POLICY_DENIED");
      expect(error.details).toMatchObject({ reason: "gate_code_wrong" });
      expect(audit.at(-1)?.outcome).toBe(
        outcome === "code-wrong" && verdict === "replayed" ? "code-wrong" : outcome,
      );
    },
  );

  it("Given a non terminal actor, When requiring, Then the owner is asked in words with the old and new values", async () => {
    const { gate, asks, audit } = setup();
    const { before, after } = looser();

    await gate.requireForConfigChange("admin.reload.escalation", before, after, "unknown");

    expect(asks).toHaveLength(1);
    expect(asks[0]?.words).toBe(
      "change the sessions mode from ask for approval on every action to automatic and change the wa send mode from read-only to send",
    );
    expect(audit.map((a) => a.outcome)).toEqual(["asked", "approved"]);
  });

  it.each(["denied", "timeout", "unavailable", "busy"] as const)(
    "Given the owner answer is %s, When asked, Then the action is denied",
    async (ownerAnswer) => {
      const { gate } = setup({ ownerAnswer });

      const error = await failure(gate.require("admin.shutdown", {}, "unknown"));

      expect(error.code).toBe("POLICY_DENIED");
    },
  );

  it("Given the assistant actor, When requiring, Then it is denied without asking anybody or reading any code", async () => {
    const { gate, asks, codes, presence } = setup();

    const error = await failure(runWithGateCode("123456", () => gate.require("logout", {}, "assistant")));

    expect(error.code).toBe("POLICY_DENIED");
    expect(asks).toHaveLength(0);
    expect(codes).toHaveLength(0);
    expect(presence.requests).toHaveLength(0);
  });

  it("Given the popup is on, When requiring, Then the old dialog path runs and the authenticator is not used", async () => {
    const { gate, presence, asks, codes } = setup({ macDialog: true });

    await gate.require("logout", {}, "cli");

    expect(presence.requests).toHaveLength(1);
    expect(asks).toHaveLength(0);
    expect(codes).toHaveLength(0);
  });

  it("Given no authenticator is wired and the popup is off, When requiring, Then it fails closed with a clear reason", async () => {
    const { gate } = setup({ authenticator: false });

    const error = await failure(gate.require("logout", {}, "cli"));

    expect(error.details).toMatchObject({ reason: "gate_no_channel" });
  });

  it("Given a tighter or neutral change, When checking, Then nothing is asked", async () => {
    const { gate, asks } = setup();
    const { before, after } = looser();

    await gate.requireForConfigChange("policy.update", after, before, "cli");

    expect(asks).toHaveLength(0);
  });
});

describe("human gate: a new Claude account always needs the authenticator code", () => {
  it("Given the Mac popup is on, When config gains a Claude account, Then the owner is asked for the code and the popup is never shown", async () => {
    const { gate, presence, asks } = setup({ macDialog: true });
    const { before, after } = newAccount();

    await gate.requireForConfigChange("admin.reload.escalation", before, after, "unknown");

    expect(presence.requests).toHaveLength(0);
    expect(asks).toHaveLength(1);
    expect(asks[0]?.words).toContain("/Users/me/claude-2");
  });

  it("Given the popup is on and the owner denies the code, When config gains a Claude account, Then it is denied even though the popup would approve", async () => {
    const { gate, presence } = setup({ macDialog: true, ownerAnswer: "denied" });
    const { before, after } = newAccount();

    const error = await failure(
      gate.requireForConfigChange("admin.reload.escalation", before, after, "unknown"),
    );

    expect(error.code).toBe("POLICY_DENIED");
    expect(presence.requests).toHaveLength(0);
  });

  it("Given the gate mode is off in the approved baseline, When config gains a Claude account, Then the code is still asked", async () => {
    const { gate, asks, audit } = setup({ mode: "off" });
    const { before, after } = newAccount();

    await gate.requireForConfigChange("admin.reload.escalation", before, after, "unknown");

    expect(asks).toHaveLength(1);
    expect(audit.map((a) => a.outcome)).not.toContain("gate-off");
  });

  it("Given the action is turned off in the gate table, When config gains a Claude account, Then the code is still asked", async () => {
    const { gate, asks } = setup({ gated: false });
    const { before, after } = newAccount();

    await gate.requireForConfigChange("assistant.config.escalate", before, after, "unknown");

    expect(asks).toHaveLength(1);
  });

  it("Given the terminal without a code, When config gains a Claude account, Then the code is required (no popup fallback)", async () => {
    const { gate, presence } = setup({ macDialog: true });
    const { before, after } = newAccount();

    const error = await failure(gate.requireForConfigChange("policy.update", before, after, "cli"));

    expect(error.details).toMatchObject({ reason: "gate_code_required" });
    expect(presence.requests).toHaveLength(0);
  });

  it("Given no authenticator is wired and the popup is on, When config gains a Claude account, Then it fails closed", async () => {
    const { gate, presence } = setup({ macDialog: true, authenticator: false });
    const { before, after } = newAccount();

    const error = await failure(
      gate.requireForConfigChange("admin.reload.escalation", before, after, "unknown"),
    );

    expect(error.details).toMatchObject({ reason: "gate_no_channel" });
    expect(presence.requests).toHaveLength(0);
  });

  it("Given an account folder swapped for another, When checking, Then the code is asked as for a new account", async () => {
    const { gate, asks, presence } = setup({ macDialog: true });
    const { after: before } = newAccount("/Users/me/claude-2");
    const { after } = newAccount("/Users/me/claude-3");

    await gate.requireForConfigChange("admin.reload.escalation", before, after, "unknown");

    expect(asks).toHaveLength(1);
    expect(presence.requests).toHaveLength(0);
  });

  it("Given other loosened keys and the popup on, When nothing touches the accounts, Then the popup path still runs", async () => {
    const { gate, presence, asks } = setup({ macDialog: true });
    const { before, after } = looser();

    await gate.requireForConfigChange("admin.reload.escalation", before, after, "unknown");

    expect(presence.requests).toHaveLength(1);
    expect(asks).toHaveLength(0);
  });
});

describe("describeGateRequest", () => {
  it("Given a known action without changes, When describing, Then it is a plain pt-BR verb phrase", () => {
    expect(describeGateRequest("admin.shutdown")).toBe("shut down the wa daemon");
  });

  it("Given an unknown config path with hostile text, When describing, Then it is sanitized and has no dash or guillemet", () => {
    const words = describeGateRequest("policy.update", [
      { path: "assistant.x—y", direction: "looser", before: "a\nb", after: "«c»" },
    ]);

    expect(words).not.toMatch(/[–—«»\n]/);
    expect(words).toContain("change the");
  });

  it("Given the session browser turned on, When describing, Then it is a plain pt-BR sentence", () => {
    const words = describeGateRequest("policy.update", [
      { path: "assistant.sessions.browser.enabled", direction: "looser", before: "false", after: "true" },
    ]);

    expect(words).toBe("change the sessions browser from off to on");
    expect(words).not.toMatch(/[–—«»\n]/);
  });

  it("Given the browser executable chosen from the automatic default, When describing, Then null reads as automatic", () => {
    const words = describeGateRequest("policy.update", [
      {
        path: "assistant.sessions.browser.executablePath",
        direction: "looser",
        before: "null",
        after: "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      },
    ]);

    expect(words).toContain("from automatic (the system default) to ");
    expect(words).not.toContain("null");
  });

  it("Given more than three changes, When describing, Then the rest is counted", () => {
    const changes = ["a", "b", "c", "d", "e"].map((p) => ({
      path: `policy.${p}`,
      direction: "looser" as const,
      before: "false",
      after: "true",
    }));

    expect(describeGateRequest("policy.update", changes)).toMatch(/and 2 more changes$/);
  });
});

describe("errors returned to the caller never show the account folder", () => {
  const FOLDER = "/Users/me/claude-2";
  const COUNTED = "add one new Claude Code account to the queue of accounts that answer for me";
  const noTerminal = <T>(fn: () => Promise<T>): Promise<T> => runWithGateCode(null, fn, { noTerminal: true });
  const expectCounted = (error: WaError) => {
    expect(JSON.stringify({ message: error.message, details: error.details })).not.toContain(FOLDER);
    expect(error.details).toMatchObject({ words: COUNTED });
  };

  it.each(["denied", "timeout", "unavailable", "busy"] as const)(
    "(G) Given a command without a terminal adding an account and the owner answer %s, when the gate refuses, then the message and the details count the account and the owner was asked with the folder",
    async (ownerAnswer) => {
      const { gate, asks } = setup({ ownerAnswer });
      const { before, after } = newAccount(FOLDER);

      const error = await failure(
        noTerminal(() => gate.requireForConfigChange("policy.update", before, after, "cli")),
      );

      expectCounted(error);
      expect(asks[0]?.words).toContain(FOLDER);
    },
  );

  it("(G) Given a command without a terminal whose message says the change, when the owner channel is missing, then the message itself counts the account", async () => {
    const { gate } = setup({ ownerAnswer: "unavailable" });
    const { before, after } = newAccount(FOLDER);

    const error = await failure(
      noTerminal(() => gate.requireForConfigChange("policy.update", before, after, "cli")),
    );

    expect(error.message).toContain(COUNTED);
  });

  it("(G) Given the terminal without a code, when config gains an account, then the code-required message and details count the account", async () => {
    const { gate } = setup();
    const { before, after } = newAccount(FOLDER);

    const error = await failure(gate.requireForConfigChange("policy.update", before, after, "cli"));

    expectCounted(error);
    expect(error.message).toContain(COUNTED);
  });

  it("(G) Given no authenticator wired, when config gains an account, then the details count the account", async () => {
    const { gate } = setup({ authenticator: false });
    const { before, after } = newAccount(FOLDER);

    const error = await failure(
      gate.requireForConfigChange("admin.reload.escalation", before, after, "unknown"),
    );

    expectCounted(error);
  });
});
