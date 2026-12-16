/**
 * Command without a terminal: a CLI without a TTY requests the WhatsApp channel and the gate asks the owner,
 * with the whole change and who asked, for the actions that accept this path. Synthetic data.
 */
import { describe, expect, it } from "vitest";
import { diffConfigs, type EffectiveConfig } from "../../../src/agent/human-gate/config-diff.js";
import {
  createHumanGate,
  type DeniedRequestMemory,
  type GateAuthenticator,
  type GateDecision,
  type GateOwnerAsk,
  NO_TERMINAL_REQUESTER,
} from "../../../src/agent/human-gate/human-gate.js";
import { runWithGateCode } from "../../../src/agent/human-gate/terminal-code.js";
import { WaError } from "../../../src/core/types.js";
import { defaultAssistantConfig } from "../../../src/policy/assistant-config-schema.js";
import { defaultPolicyConfig } from "../../../src/policy/config-schema.js";
import { FakeClock } from "../../helpers/fake-clock.js";

type Answer = Awaited<ReturnType<GateAuthenticator["askOwner"]>>;

class MemoryOfDenials implements DeniedRequestMemory {
  readonly remembered: string[] = [];
  async recentlyDenied(fingerprint: string): Promise<boolean> {
    return this.remembered.includes(fingerprint);
  }
  async remember(fingerprint: string): Promise<void> {
    this.remembered.push(fingerprint);
  }
}

function setup(answers: Answer[] = ["approved"], maxDialogs = 100) {
  const clock = new FakeClock();
  const asks: GateOwnerAsk[] = [];
  const audit: GateDecision[] = [];
  const notices: string[] = [];
  const memory = new MemoryOfDenials();
  const authenticator: GateAuthenticator = {
    verifyTerminalCode: async () => "approved",
    askOwner: async (request) => {
      asks.push(request);
      return answers.shift() ?? "approved";
    },
  };
  const gate = createHumanGate({
    authenticator,
    macDialog: () => false,
    clock,
    getMode: () => "dialog",
    audit: (d) => audit.push(d),
    notify: (text) => notices.push(text),
    recipientName: (entry) => (entry === "5511900009999" ? "Alice" : null),
    deniedRequests: memory,
    maxDialogs,
  });
  return { gate, clock, asks, audit, notices, memory };
}

function allowing(...added: string[]): { before: EffectiveConfig; after: EffectiveConfig } {
  const policy = defaultPolicyConfig("/state", "darwin");
  const assistant = defaultAssistantConfig();
  return {
    before: { policy: { ...policy, allowedRecipients: ["5511900000001"] }, assistant },
    after: { policy: { ...policy, allowedRecipients: ["5511900000001", ...added] }, assistant },
  };
}

const noTerminal = <T>(fn: () => Promise<T>): Promise<T> => runWithGateCode(null, fn, { noTerminal: true });

const failure = async (promise: Promise<unknown>): Promise<WaError> => {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(WaError);
  return error as WaError;
};

const JAQUELINE =
  "add the number +55 11 90000-9999 (Alice, name saved in your contacts) to the list of who may receive messages sent by the agent";

describe("human gate for a command without a terminal", () => {
  it("Given a CLI without a terminal allowing a number, When the owner confirms with the code, Then it passes after one exact ask that names the requester", async () => {
    const { gate, asks, audit } = setup(["approved"]);
    const { before, after } = allowing("5511900009999");

    const diff = await noTerminal(() => gate.requireForConfigChange("policy.update", before, after, "cli"));

    expect(diff.requiresGate).toBe(true);
    expect(asks).toEqual([{ action: "policy.update", words: JAQUELINE, requester: NO_TERMINAL_REQUESTER() }]);
    expect(NO_TERMINAL_REQUESTER()).toMatch(/command without a terminal.*agent session.*not from you/);
    expect(audit.map((a) => a.outcome)).toEqual(["asked", "approved"]);
  });

  it("Given the owner's answer is denied, When requiring, Then it is denied and the same request is not asked again", async () => {
    const { gate, asks, memory } = setup(["denied", "approved"]);
    const { before, after } = allowing("5511900009999");
    const ask = () => noTerminal(() => gate.requireForConfigChange("policy.update", before, after, "cli"));

    const first = await failure(ask());
    const second = await failure(ask());

    expect(first.details).toMatchObject({ reason: "gate_whatsapp_denied" });
    expect(second.details).toMatchObject({ reason: "gate_whatsapp_recently_denied" });
    expect(asks).toHaveLength(1);
    expect(memory.remembered).toHaveLength(1);
  });

  it("Given the request was replaced by another or the gate locked, When the same request is made again, Then it is not remembered as a refusal and the owner is asked again", async () => {
    for (const [answer, reason] of [
      ["superseded", "gate_whatsapp_superseded"],
      ["locked", "gate_whatsapp_locked"],
    ] as const) {
      const { gate, asks, memory } = setup([answer, "approved"]);
      const { before, after } = allowing("5511900009999");
      const ask = () => noTerminal(() => gate.requireForConfigChange("policy.update", before, after, "cli"));

      const first = await failure(ask());
      await ask();

      expect(first.details).toMatchObject({ reason });
      expect(first.message).not.toMatch(/owner denied|did not confirm/);
      expect(asks).toHaveLength(2);
      expect(memory.remembered).toHaveLength(0);
    }
  });

  it("Given the request expired without an answer, When the same request is made again, Then the owner is asked again at once", async () => {
    const { gate, asks, memory } = setup(["timeout", "approved"]);
    const { before, after } = allowing("5511900009999");
    const ask = () => noTerminal(() => gate.requireForConfigChange("policy.update", before, after, "cli"));

    const first = await failure(ask());
    await ask();

    expect(first.details).toMatchObject({ reason: "gate_whatsapp_timeout" });
    expect(asks).toHaveLength(2);
    expect(memory.remembered).toHaveLength(0);
  });

  it("Given the request expires, When requiring, Then the owner is told once that nothing changed", async () => {
    const { gate, notices } = setup(["timeout"]);
    const { before, after } = allowing("5511900009999");

    await failure(noTerminal(() => gate.requireForConfigChange("policy.update", before, after, "cli")));

    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatch(/expired without the code, so nothing changed/);
    expect(notices[0]).toContain("+55 11 90000-9999");
  });

  it("(item 6) Given a new Claude account that the owner lets expire, When the owner is told, Then the notice has no folder (only the request had it)", async () => {
    const { gate, asks, notices } = setup(["timeout"]);
    const policy = defaultPolicyConfig("/state", "darwin");
    const before = defaultAssistantConfig();
    const folder = "/Users/me/Alice accounts/claude 2";
    const after = {
      ...before,
      backends: [
        ...before.backends,
        {
          id: "claude-2",
          kind: "claude-cli" as const,
          configDir: folder,
          classes: ["assistant-turn" as const],
        },
      ],
    };

    await failure(
      noTerminal(() =>
        gate.requireForConfigChange(
          "policy.update",
          { policy, assistant: before },
          { policy, assistant: after },
          "cli",
        ),
      ),
    );

    expect(asks[0]?.words).toContain(folder);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatch(/expired without the code, so nothing changed/);
    expect(notices[0]).not.toContain(folder);
  });

  it("Given a denied number, When a different number is asked, Then it is asked (the memory is per request)", async () => {
    const { gate, asks } = setup(["denied", "approved"]);
    const first = allowing("5511900009999");
    const second = allowing("5511988887777");

    await failure(
      noTerminal(() => gate.requireForConfigChange("policy.update", first.before, first.after, "cli")),
    );
    await noTerminal(() => gate.requireForConfigChange("policy.update", second.before, second.after, "cli"));

    expect(asks).toHaveLength(2);
  });

  it("Given no assistant running (no WhatsApp channel), When requiring, Then it is denied with the terminal instruction and not remembered", async () => {
    const { gate, memory } = setup(["unavailable"]);
    const { before, after } = allowing("5511900009999");

    const error = await failure(
      noTerminal(() => gate.requireForConfigChange("policy.update", before, after, "cli")),
    );

    expect(error.details).toMatchObject({ reason: "gate_whatsapp_unavailable" });
    expect(error.message).toMatch(/Run it in a terminal to type the code/);
    expect(memory.remembered).toHaveLength(0);
  });

  it("Given another code request is pending, When requiring, Then it is refused as busy without a second ask", async () => {
    const { gate } = setup(["busy"]);
    const { before, after } = allowing("5511900009999");

    const error = await failure(
      noTerminal(() => gate.requireForConfigChange("policy.update", before, after, "cli")),
    );

    expect(error.details).toMatchObject({ reason: "gate_whatsapp_busy" });
  });

  it("Given the assistant actor, When it claims to have no terminal, Then it is denied before any ask", async () => {
    const { gate, asks, audit } = setup();
    const { before, after } = allowing("5511900009999");

    const error = await failure(
      noTerminal(() => gate.requireForConfigChange("policy.update", before, after, "assistant")),
    );

    expect(error.code).toBe("POLICY_DENIED");
    expect(asks).toHaveLength(0);
    expect(audit.map((a) => a.outcome)).toEqual(["assistant-denied"]);
  });

  it("Given 300 asks in the hour, When the 301st comes, Then it is refused without asking until the hour passes", async () => {
    const limit = 300;
    const { gate, asks, clock } = setup([...Array<Answer>(limit).fill("denied"), "approved"], limit + 1);
    const ask = (number: string) => {
      const { before, after } = allowing(number);
      return noTerminal(() => gate.requireForConfigChange("policy.update", before, after, "cli"));
    };
    const numberAt = (i: number) => `55119${String(i + 1000).padStart(8, "0")}`;

    for (let i = 0; i < limit; i += 1) await failure(ask(numberAt(i)));
    const limited = await failure(ask(numberAt(limit)));
    clock.advance(3_600_000);
    await ask(numberAt(limit));

    expect(limited.details).toMatchObject({ reason: "gate_whatsapp_rate_limited" });
    expect(asks).toHaveLength(limit + 1);
  });

  it("Given asks that found no channel, When counting the hourly limit, Then they do not use it up", async () => {
    const unused = 300;
    const { gate, asks } = setup([...Array<Answer>(unused).fill("unavailable"), "approved"], unused + 1);
    const { before, after } = allowing("5511900009999");
    const ask = () => noTerminal(() => gate.requireForConfigChange("policy.update", before, after, "cli"));

    for (let i = 0; i < unused; i += 1) await failure(ask());
    await ask();

    expect(asks).toHaveLength(unused + 1);
  });

  it("Given more numbers than one message can spell out, When requiring, Then it is refused without asking", async () => {
    const { gate, asks } = setup();
    const many = ["5511900000021", "5511900000022", "5511900000023", "5511900000024", "5511900000025"];
    const { before, after } = allowing(...many, "5511900000026");

    const error = await failure(
      noTerminal(() => gate.requireForConfigChange("policy.update", before, after, "cli")),
    );

    expect(error.details).toMatchObject({ reason: "gate_whatsapp_too_broad" });
    expect(asks).toHaveLength(0);
  });

  it("Given an action outside the WhatsApp path (logout), When a command without a terminal requires it, Then it still asks for the terminal code", async () => {
    const { gate, asks } = setup();

    const error = await failure(noTerminal(() => gate.require("logout", {}, "cli")));

    expect(error.details).toMatchObject({ reason: "gate_code_required" });
    expect(asks).toHaveLength(0);
  });

  it("Given a CLI call that did not ask for the WhatsApp channel, When requiring, Then it keeps asking for the terminal code", async () => {
    const { gate, asks } = setup();
    const { before, after } = allowing("5511900009999");

    const error = await failure(gate.requireForConfigChange("policy.update", before, after, "cli"));

    expect(error.details).toMatchObject({ reason: "gate_code_required" });
    expect(asks).toHaveLength(0);
  });

  it("Given a stricter update (removing a number), When a command without a terminal sends it, Then it passes without asking", async () => {
    const { gate, asks } = setup();
    const { before, after } = allowing("5511900009999");

    const diff = await noTerminal(() => gate.requireForConfigChange("policy.update", after, before, "cli"));

    expect(diffConfigs(after, before).requiresGate).toBe(false);
    expect(diff.requiresGate).toBe(false);
    expect(asks).toHaveLength(0);
  });
});
