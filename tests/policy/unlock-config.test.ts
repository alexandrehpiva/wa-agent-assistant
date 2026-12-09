import { describe, expect, it } from "vitest";
import { diffConfigs, type EffectiveConfig } from "../../src/agent/human-gate/config-diff.js";
import {
  DEFAULT_UNLOCK_MAX_EXPIRY_MINUTES,
  defaultAssistantConfig,
  parseAssistantConfig,
} from "../../src/policy/assistant-config-schema.js";
import { defaultPolicyConfig } from "../../src/policy/config-schema.js";
import { DEFAULT_MAX_EXPIRY_MINUTES } from "../../src/unlock/chat-grant.js";

// There is no default bypass duration; `assistant.unlock.maxExpiryMinutes` is only the ceiling (guard).

describe("assistant.unlock.maxExpiryMinutes", () => {
  it("Given no unlock config, when parsed, then there is only a ceiling (12 hours) and no default duration key", () => {
    const config = defaultAssistantConfig();
    expect(config.unlock).toEqual({ maxExpiryMinutes: 720 });
    expect(DEFAULT_UNLOCK_MAX_EXPIRY_MINUTES).toBe(DEFAULT_MAX_EXPIRY_MINUTES);
  });

  it("Given null, when parsed, then the ceiling is removed", () => {
    expect(parseAssistantConfig({ unlock: { maxExpiryMinutes: null } }).unlock.maxExpiryMinutes).toBeNull();
  });

  it("Given zero, a fraction, more than a year or an unknown key, when parsed, then it is rejected", () => {
    for (const bad of [
      { maxExpiryMinutes: 0 },
      { maxExpiryMinutes: 1.5 },
      { maxExpiryMinutes: 525_601 },
      { defaultMinutes: 60 },
    ]) {
      expect(() => parseAssistantConfig({ unlock: bad })).toThrow(/assistant\.unlock/);
    }
  });

  it("Given the ceiling raised or removed, when diffing, then it is looser (human gate); lowered is tighter", () => {
    const base: EffectiveConfig = {
      policy: defaultPolicyConfig("/state", "darwin"),
      assistant: defaultAssistantConfig(),
    };
    const with_ = (value: number | null): EffectiveConfig => {
      const c = structuredClone(base);
      c.assistant.unlock.maxExpiryMinutes = value;
      return c;
    };
    const direction = (after: EffectiveConfig) =>
      diffConfigs(base, after).changes.map((c) => [c.path, c.direction]);
    expect(direction(with_(1440))).toEqual([["assistant.unlock.maxExpiryMinutes", "looser"]]);
    expect(direction(with_(null))).toEqual([["assistant.unlock.maxExpiryMinutes", "looser"]]);
    expect(direction(with_(60))).toEqual([["assistant.unlock.maxExpiryMinutes", "tighter"]]);
  });
});
