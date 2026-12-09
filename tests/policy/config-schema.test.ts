import { describe, expect, it } from "vitest";
import { WaError } from "../../src/core/types.js";
import { defaultPolicyConfig, parsePolicyConfig } from "../../src/policy/config-schema.js";

const STATE = "/home/x/.wa-agent";

function problems(raw: unknown, stateDir?: string): string[] {
  try {
    parsePolicyConfig(raw, { stateDir });
  } catch (e) {
    expect(e).toBeInstanceOf(WaError);
    expect((e as WaError).code).toBe("INVALID_INPUT");
    return (e as WaError).details?.problems as string[];
  }
  throw new Error("expected parse to fail");
}

describe("policy config", () => {
  it("given a state dir, when asking defaults, then they match the documented safe values", () => {
    expect(defaultPolicyConfig(STATE, "darwin")).toEqual({
      mode: "readonly",
      dryRun: false,
      allowedRecipients: [],
      allowGroups: false,
      rateLimits: {
        perMinute: 6,
        perHour: 60,
        perDay: 300,
        perChatPerMinute: 3,
        interactionsPerMinute: 30,
        jitterMinMs: 800,
        jitterMaxMs: 3500,
      },
      mediaRoots: [`${STATE}/outbox`],
      maxMediaBytes: 64 * 1024 * 1024,
      agentMayConfirmDrafts: false,
      humanGate: "dialog",
      humanGateMacDialog: false,
      groupSendConfirmation: "always",
      groupsWithoutConfirmation: [],
    });
  });

  it("given a non-macOS platform, when asking defaults, then the human gate is off", () => {
    expect(defaultPolicyConfig(STATE, "linux").humanGate).toBe("off");
  });

  it("given an unknown humanGate value, when parsing, then it is rejected naming the key", () => {
    const found = problems({ ...defaultPolicyConfig(STATE), humanGate: "touchid" });
    expect(found[0]).toMatch(/^policy\.humanGate:/);
  });

  it("given agentMayConfirmDrafts as a string, when parsing, then it is rejected naming the key", () => {
    const base = defaultPolicyConfig(STATE);
    expect(problems({ ...base, agentMayConfirmDrafts: "yes" })[0]).toMatch(/^policy\.agentMayConfirmDrafts/);
  });

  it("given the full defaults, when parsing, then it round-trips unchanged", () => {
    const defaults = defaultPolicyConfig(STATE);
    expect(parsePolicyConfig(defaults)).toEqual(defaults);
  });

  it("given a partial config and a stateDir, when parsing, then missing keys take defaults and present keys win", () => {
    const parsed = parsePolicyConfig(
      { mode: "send", allowedRecipients: ["+55 11 99999-0001"], rateLimits: { perMinute: 2 } },
      { stateDir: STATE },
    );
    expect(parsed.mode).toBe("send");
    expect(parsed.rateLimits.perMinute).toBe(2);
    expect(parsed.rateLimits.perHour).toBe(60);
    expect(parsed.allowedRecipients).toEqual(["+55 11 99999-0001"]);
    expect(parsed.mediaRoots).toEqual([`${STATE}/outbox`]);
  });

  it("given a partial config without stateDir, when parsing, then missing keys are errors", () => {
    expect(problems({ mode: "send" }).some((p) => p.startsWith("policy.dryRun"))).toBe(true);
  });

  it("given an unknown key, when parsing, then it is rejected with its path", () => {
    expect(problems({ ...defaultPolicyConfig(STATE), allowAll: true })[0]).toContain("allowAll");
    const rl = { ...defaultPolicyConfig(STATE).rateLimits, burst: 1 };
    expect(problems({ ...defaultPolicyConfig(STATE), rateLimits: rl }).join()).toContain("policy.rateLimits");
  });

  it("given an invalid mode, when parsing, then the error names policy.mode", () => {
    expect(problems({ ...defaultPolicyConfig(STATE), mode: "yolo" })[0]).toMatch(/^policy\.mode:/);
  });

  it("given wrong types, when parsing, then nothing is coerced", () => {
    const base = defaultPolicyConfig(STATE);
    expect(problems({ ...base, dryRun: "true" })[0]).toMatch(/^policy\.dryRun/);
    expect(problems({ ...base, allowGroups: 1 })[0]).toMatch(/^policy\.allowGroups/);
    expect(problems({ ...base, maxMediaBytes: "100" })[0]).toMatch(/^policy\.maxMediaBytes/);
    expect(problems({ ...base, rateLimits: { ...base.rateLimits, perMinute: "6" } })[0]).toMatch(
      /^policy\.rateLimits\.perMinute/,
    );
  });

  it("given non-positive or fractional limits, when parsing, then they are rejected", () => {
    const base = defaultPolicyConfig(STATE);
    expect(problems({ ...base, rateLimits: { ...base.rateLimits, perMinute: 0 } })).toHaveLength(1);
    expect(problems({ ...base, rateLimits: { ...base.rateLimits, perHour: 1.5 } })).toHaveLength(1);
    expect(problems({ ...base, rateLimits: { ...base.rateLimits, jitterMinMs: -1 } })).toHaveLength(1);
  });

  it("given jitter min above max, when parsing, then the error explains it", () => {
    const base = defaultPolicyConfig(STATE);
    const found = problems({
      ...base,
      rateLimits: { ...base.rateLimits, jitterMinMs: 5000, jitterMaxMs: 100 },
    });
    expect(found[0]).toContain("jitterMaxMs must be greater than or equal to jitterMinMs");
  });

  it("given a wildcard recipient, when parsing, then it is rejected with a helpful message", () => {
    const found = problems({ ...defaultPolicyConfig(STATE), allowedRecipients: ["*"] });
    expect(found[0]).toContain("policy.allowedRecipients.0");
    expect(found[0]).toContain("wildcard");
  });

  it("given junk recipients, when parsing, then each is reported", () => {
    const found = problems({
      ...defaultPolicyConfig(STATE),
      allowedRecipients: ["ana", "123", "5511999990001"],
    });
    expect(found).toHaveLength(2);
  });

  it("given non-object input, when parsing, then it fails", () => {
    expect(problems(null)).toHaveLength(1);
    expect(problems("readonly", STATE)).toHaveLength(1);
    expect(problems([], STATE)).toHaveLength(1);
  });
});
