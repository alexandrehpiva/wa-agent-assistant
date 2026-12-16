import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { EffectiveConfig } from "../../src/agent/human-gate/config-diff.js";
import { createHumanGate, type GateAuthenticator } from "../../src/agent/human-gate/human-gate.js";
import { runWithGateCode } from "../../src/agent/human-gate/terminal-code.js";
import { TOTP_STATE_SQL } from "../../src/core/totp-state.js";
import { createGateAuthenticator, GateCodeBridge } from "../../src/daemon/gate-code.js";
import { defaultAssistantConfig } from "../../src/policy/assistant-config-schema.js";
import { defaultPolicyConfig } from "../../src/policy/config-schema.js";
import { createSeedStore, secretBackendOptions } from "../../src/secrets/secret-backends.js";
import { counterAt, generateSeed, hotp } from "../../src/secrets/totp.js";
import { SqliteTotpStateStore, TotpGate } from "../../src/secrets/totp-gate.js";
import { FakeClock } from "../helpers/fake-clock.js";
import { FakeHumanPresence } from "../helpers/fake-human-presence.js";

let stateDir: string;
beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "wa-sec-"));
});
afterEach(() => rmSync(stateDir, { recursive: true, force: true }));

/** A real authenticator over a seed kept in a file (linux mode); only the clock is fixed to the current time. */
function linuxAuthenticator(): { authenticator: GateAuthenticator; seed: Buffer } {
  const seedStore = createSeedStore(secretBackendOptions(stateDir, "linux"));
  const seed = generateSeed();
  seedStore.write(seed);
  const db = new DatabaseSync(join(stateDir, "agent.sqlite"));
  db.exec(TOTP_STATE_SQL);
  new TotpGate({ keychain: seedStore, store: new SqliteTotpStateStore(db), clock: Date.now }).markEnrolled(
    Date.now(),
    0,
  );
  db.close();
  const real = createGateAuthenticator({ stateDir, keychain: seedStore, bridge: new GateCodeBridge() });
  return { authenticator: { ...real, askOwner: async () => "denied" }, seed };
}

function configs(): { before: EffectiveConfig; after: EffectiveConfig } {
  const base = defaultAssistantConfig();
  // Default policy of a non-darwin system: humanGate "off".
  const policy = defaultPolicyConfig("/state", "linux");
  return {
    before: { policy, assistant: { ...base, webChannel: { ...base.webChannel, enabled: false } } },
    after: { policy, assistant: { ...base, webChannel: { ...base.webChannel, enabled: true } } },
  };
}

function gateOf(authenticator: GateAuthenticator) {
  const policy = defaultPolicyConfig("/state", "linux");
  return createHumanGate({
    presence: new FakeHumanPresence().answer("unavailable"),
    authenticator,
    macDialog: () => false,
    clock: new FakeClock(),
    getMode: () => policy.humanGate,
    audit: () => undefined,
  });
}

describe("the code gate with the seed in a file (linux mode)", () => {
  it("Given the default linux humanGate, Then it stays off (this slice does not change the default)", () => {
    expect(defaultPolicyConfig("/state", "linux").humanGate).toBe("off");
  });

  it("Given an enrolled seed in a file, When a code generated from it is submitted, Then the gate accepts it once and refuses a replay", async () => {
    const { authenticator, seed } = linuxAuthenticator();
    const code = hotp(seed, counterAt(Date.now()));

    expect(await authenticator.verifyTerminalCode(code)).toBe("approved");
    expect(await authenticator.verifyTerminalCode(code)).toBe("replayed");
  });

  for (const action of ["assistant.settings.update", "assistant.webChannel.update"] as const) {
    it(`Given humanGate off, When ${action} loosens the config without a code, Then it is refused`, async () => {
      const { authenticator } = linuxAuthenticator();
      const { before, after } = configs();
      const withSetting = {
        before,
        after: {
          ...after,
          assistant: { ...after.assistant, limits: { ...after.assistant.limits, dailyBudgetUsd: null } },
        },
      };

      const error = await gateOf(authenticator)
        .requireForConfigChange(action, withSetting.before, withSetting.after, "cli")
        .then(
          () => null,
          (e: unknown) => e as { code?: string },
        );

      expect(error?.code).toBe("POLICY_DENIED");
    });

    it(`Given humanGate off and a seed in a file, When ${action} carries the right code, Then it passes`, async () => {
      const { authenticator, seed } = linuxAuthenticator();
      const { before, after } = configs();
      const code = hotp(seed, counterAt(Date.now()));
      const widened = {
        ...after,
        assistant: { ...after.assistant, limits: { ...after.assistant.limits, dailyBudgetUsd: null } },
      };

      const diff = await runWithGateCode(code, () =>
        gateOf(authenticator).requireForConfigChange(action, before, widened, "cli"),
      );

      expect(diff.requiresGate).toBe(true);
    });
  }
});
