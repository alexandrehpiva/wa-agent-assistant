import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { EffectiveConfig } from "../../src/agent/human-gate/config-diff.js";
import {
  createHumanGate,
  type GateAuthenticator,
  type GateOwnerAsk,
} from "../../src/agent/human-gate/human-gate.js";
import { runWithGateCode } from "../../src/agent/human-gate/terminal-code.js";
import { loadAssistantConfig, saveAssistantWebChannel } from "../../src/daemon/config.js";
import { resolveDaemonPaths } from "../../src/daemon/paths.js";
import { defaultAssistantConfig } from "../../src/policy/assistant-config-schema.js";
import { defaultPolicyConfig } from "../../src/policy/config-schema.js";
import { FakeClock } from "../helpers/fake-clock.js";
import { FakeHumanPresence } from "../helpers/fake-human-presence.js";

type OwnerAnswer = Awaited<ReturnType<GateAuthenticator["askOwner"]>>;

function gateSetup(macDialog: boolean, answers: OwnerAnswer[] = [], maxDialogs?: number) {
  const presence = new FakeHumanPresence().answer("approved");
  const codes: string[] = [];
  const asks: GateOwnerAsk[] = [];
  const authenticator: GateAuthenticator = {
    verifyTerminalCode: async (code) => {
      codes.push(code);
      return "approved";
    },
    askOwner: async (request) => {
      asks.push(request);
      return answers.shift() ?? "approved";
    },
  };
  const clock = new FakeClock();
  const gate = createHumanGate({
    presence,
    authenticator,
    macDialog: () => macDialog,
    clock,
    getMode: () => "dialog",
    audit: () => undefined,
    ...(maxDialogs === undefined ? {} : { maxDialogs }),
  });
  return { gate, presence, codes, asks, clock };
}

function configs(from: boolean, to: boolean): { before: EffectiveConfig; after: EffectiveConfig } {
  const base = defaultAssistantConfig();
  const policy = defaultPolicyConfig("/state", "darwin");
  return {
    before: { policy, assistant: { ...base, webChannel: { ...base.webChannel, enabled: from } } },
    after: { policy, assistant: { ...base, webChannel: { ...base.webChannel, enabled: to } } },
  };
}

describe("the gate for turning the panel chat on", () => {
  it("Given the popup is on, When the chat is turned on from the terminal without a code, Then the gate asks the authenticator code and shows no popup", async () => {
    const { gate, presence } = gateSetup(true);
    const { before, after } = configs(false, true);

    const error = await gate.requireForConfigChange("assistant.webChannel.update", before, after, "cli").then(
      () => null,
      (e: unknown) => e as { details?: { reason?: string } },
    );

    expect(error?.details?.reason).toBe("gate_code_required");
    expect(presence.requests).toHaveLength(0);
  });

  it("Given the right code from the terminal, When the chat is turned on, Then it passes", async () => {
    const { gate, codes } = gateSetup(true);
    const { before, after } = configs(false, true);

    await runWithGateCode("123456", () =>
      gate.requireForConfigChange("assistant.webChannel.update", before, after, "cli"),
    );

    expect(codes).toEqual(["123456"]);
  });

  it("Given the chat is on, When it is turned off, Then no code is asked", async () => {
    const { gate, presence, codes } = gateSetup(true);
    const { before, after } = configs(true, false);

    await gate.requireForConfigChange("assistant.webChannel.update", before, after, "cli");

    expect(codes).toEqual([]);
    expect(presence.requests).toHaveLength(0);
  });
});

const noTerminal = <T>(fn: () => Promise<T>): Promise<T> => runWithGateCode(null, fn, { noTerminal: true });
const reasonOf = (promise: Promise<unknown>): Promise<string | undefined> =>
  promise.then(
    () => undefined,
    (e: unknown) => (e as { details?: { reason?: string } }).details?.reason,
  );
const turnOn = (gate: ReturnType<typeof gateSetup>["gate"]) => {
  const { before, after } = configs(false, true);
  return gate.requireForConfigChange("assistant.webChannel.update", before, after, "cli");
};

describe("turning the panel chat on without a terminal (code asked on WhatsApp)", () => {
  it("Given a command without a terminal, When the owner sends the right code, Then the chat is turned on after one ask that states the change and no terminal code is used", async () => {
    const { gate, asks, codes, presence } = gateSetup(true, ["approved"]);

    const diff = await noTerminal(() => turnOn(gate));

    expect(diff.requiresGate).toBe(true);
    expect(asks).toHaveLength(1);
    expect(asks[0]?.action).toBe("assistant.webChannel.update");
    expect(asks[0]?.words).toBe("change the panel chat (web channel) of the assistant from off to on");
    expect(codes).toEqual([]);
    expect(presence.requests).toHaveLength(0);
  });

  it("Given a command without a terminal, When the code is wrong, expired or the gate is locked, Then the chat is not turned on and nothing is remembered as approved", async () => {
    for (const [answer, reason] of [
      ["denied", "gate_whatsapp_denied"],
      ["timeout", "gate_whatsapp_timeout"],
      ["locked", "gate_whatsapp_locked"],
      ["unavailable", "gate_whatsapp_unavailable"],
    ] as const) {
      const { gate, asks } = gateSetup(true, [answer]);

      const outcome = await reasonOf(noTerminal(() => turnOn(gate)));

      expect(outcome).toBe(reason);
      expect(asks).toHaveLength(1);
    }
  });

  it("Given a terminal, When the right code is typed, Then it passes as before without asking on WhatsApp", async () => {
    const { gate, codes, asks } = gateSetup(true);
    const { before, after } = configs(false, true);

    await runWithGateCode("123456", () =>
      gate.requireForConfigChange("assistant.webChannel.update", before, after, "cli"),
    );

    expect(codes).toEqual(["123456"]);
    expect(asks).toHaveLength(0);
  });

  it("Given a call that asked for neither a code nor WhatsApp, When the chat is turned on, Then it still requires the terminal code", async () => {
    const { gate, asks } = gateSetup(true);

    expect(await reasonOf(turnOn(gate))).toBe("gate_code_required");
    expect(asks).toHaveLength(0);
  });

  it("Given 300 code requests in the hour, When the 301st comes, Then it is refused without asking until the hour passes", async () => {
    const limit = 300;
    const { gate, asks, clock } = gateSetup(
      true,
      [...Array<OwnerAnswer>(limit).fill("timeout"), "approved"],
      limit + 1,
    );

    for (let i = 0; i < limit; i += 1) await reasonOf(noTerminal(() => turnOn(gate)));
    const limited = await reasonOf(noTerminal(() => turnOn(gate)));
    clock.advance(3_600_000);
    await noTerminal(() => turnOn(gate));

    expect(limited).toBe("gate_whatsapp_rate_limited");
    expect(asks).toHaveLength(limit + 1);
  });

  it("Given a command without a terminal, When the chat is turned off, Then no code is asked", async () => {
    const { gate, asks } = gateSetup(true);
    const { before, after } = configs(true, false);

    await noTerminal(() => gate.requireForConfigChange("assistant.webChannel.update", before, after, "cli"));

    expect(asks).toHaveLength(0);
  });
});

describe("saving the panel chat switch", () => {
  let home = "";
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it("Given a config with other assistant keys, When the switch is saved, Then only webChannel.enabled changes and it loads back", async () => {
    home = mkdtempSync(join(tmpdir(), "wa-webchannel-enable-"));
    const paths = resolveDaemonPaths({ homeDir: home });
    writeFileSync(
      paths.configPath,
      JSON.stringify({ assistant: { enabled: true, timezone: "America/Sao_Paulo" } }),
    );

    await saveAssistantWebChannel(paths, true);

    const raw = JSON.parse(readFileSync(paths.configPath, "utf8")) as { assistant: Record<string, unknown> };
    expect(raw.assistant.enabled).toBe(true);
    expect(raw.assistant.timezone).toBe("America/Sao_Paulo");
    expect((await loadAssistantConfig(paths)).webChannel.enabled).toBe(true);

    await saveAssistantWebChannel(paths, false);
    expect((await loadAssistantConfig(paths)).webChannel.enabled).toBe(false);
  });
});
