import { describe, expect, it } from "vitest";
import type { AccountAdvisor } from "../../src/agent/backends/account-advisor.js";
import type { EffectiveConfig } from "../../src/agent/human-gate/config-diff.js";
import {
  createHumanGate,
  type GateAuthenticator,
  type TerminalCodeOutcome,
} from "../../src/agent/human-gate/human-gate.js";
import { runWithGateCode } from "../../src/agent/human-gate/terminal-code.js";
import { WaError } from "../../src/core/types.js";
import { createSettingsDeps } from "../../src/daemon/settings-parts.js";
import { assistantConfigSchema } from "../../src/policy/assistant-config-schema.js";
import { defaultPolicyConfig } from "../../src/policy/config-schema.js";
import { FakeClock } from "../helpers/fake-clock.js";
import { FakeHumanPresence } from "../helpers/fake-human-presence.js";

function configs(): { before: EffectiveConfig; after: EffectiveConfig } {
  const policy = defaultPolicyConfig("/state", "darwin");
  const base = assistantConfigSchema.parse({});
  return {
    before: { policy, assistant: base },
    after: { policy, assistant: { ...base, limits: { ...base.limits, dailyBudgetUsd: null } } },
  };
}

function gateWith(mode: "dialog" | "off", macDialog: boolean, verdict: TerminalCodeOutcome = "approved") {
  const presence = new FakeHumanPresence().answer("approved");
  const codes: string[] = [];
  const authenticator: GateAuthenticator = {
    verifyTerminalCode: async (code) => {
      codes.push(code);
      return verdict;
    },
    askOwner: async () => "approved",
  };
  const gate = createHumanGate({
    presence,
    authenticator,
    macDialog: () => macDialog,
    clock: new FakeClock(),
    getMode: () => mode,
  });
  return { gate, presence, codes };
}

describe("gate action assistant.settings.update", () => {
  for (const [mode, macDialog] of [
    ["off", false],
    ["dialog", true],
  ] as const) {
    it(`Given gate mode ${mode} and macDialog ${macDialog}, When a loosening is confirmed with a code, Then only the authenticator decides and no popup shows`, async () => {
      const { gate, presence, codes } = gateWith(mode, macDialog);
      const { before, after } = configs();

      const diff = await runWithGateCode("123456", () =>
        gate.requireForConfigChange("assistant.settings.update", before, after, "cli"),
      );

      expect(diff.requiresGate).toBe(true);
      expect(codes).toEqual(["123456"]);
      expect(presence.requests).toHaveLength(0);
    });

    it(`Given gate mode ${mode} and macDialog ${macDialog}, When a loosening carries no code, Then it is refused and nothing is released`, async () => {
      const { gate, presence } = gateWith(mode, macDialog);
      const { before, after } = configs();

      const error = await gate.requireForConfigChange("assistant.settings.update", before, after, "cli").then(
        () => null,
        (e: unknown) => e,
      );

      expect(error).toBeInstanceOf(WaError);
      expect(presence.requests).toHaveLength(0);
    });
  }

  it("Given a wrong code, Then the loosening is refused", async () => {
    const { gate } = gateWith("off", false, "wrong");
    const { before, after } = configs();

    const error = await runWithGateCode("000000", () =>
      gate.requireForConfigChange("assistant.settings.update", before, after, "cli"),
    ).then(
      () => null,
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(WaError);
    expect((error as WaError).code).toBe("POLICY_DENIED");
  });
});

describe("accountUsage composition", () => {
  const base = {
    paths: {} as never,
    now: () => 0,
    gate: gateWith("off", false).gate,
    approved: () => configs().before,
    serialized: <T>(task: () => Promise<T>) => task(),
    adopt: async () => {},
    runtime: () => null,
    audit: () => {},
  };

  it("Given no account manager, Then accountUsage is available false with no accounts", async () => {
    const deps = createSettingsDeps(base);
    expect(await deps.accountUsage()).toEqual({ available: false, accounts: [] });
  });

  it("Given an advisor with no current advice, Then accountUsage is available false", async () => {
    const advisor: AccountAdvisor = { read: () => null, refresh: async () => {} };
    expect(await createSettingsDeps({ ...base, accountAdvisor: advisor }).accountUsage()).toEqual({
      available: false,
      accounts: [],
    });
  });

  it("Given an advisor with measurements, Then accountUsage lists the accounts with their percentages", async () => {
    let refreshed = 0;
    const advisor: AccountAdvisor = {
      refresh: async () => {
        refreshed += 1;
      },
      read: () => ({
        fetchedAt: 1,
        activeAccountId: "main",
        accounts: [
          {
            id: "main",
            configDir: null,
            measured: true,
            measuredAt: 5,
            blocked: false,
            blockedUntil: null,
            headroomPercent: 30,
            fiveHourPercent: 40,
            weeklyPercent: 70,
          },
          {
            id: "spare",
            configDir: "/x",
            measured: false,
            measuredAt: null,
            blocked: true,
            blockedUntil: null,
            headroomPercent: null,
          },
        ],
      }),
    };

    const usage = await createSettingsDeps({ ...base, accountAdvisor: advisor }).accountUsage();

    expect(refreshed).toBe(1);
    expect(usage).toEqual({
      available: true,
      accounts: [
        { label: "main", fiveHourPercent: 40, weeklyPercent: 70, blocked: false, measuredAt: 5 },
        { label: "spare", fiveHourPercent: null, weeklyPercent: null, blocked: true, measuredAt: null },
      ],
    });
  });
});
