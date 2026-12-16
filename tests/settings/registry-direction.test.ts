/**
 * AC-O-67: every key of the Settings registry is classified by the human gate's own table as the registry says
 * (tighter, neutral or looser), has the default the schema has, and refuses values outside its range.
 */
import {
  checkSettingValue,
  isDecimalUnit,
  SETTING_OFF,
  SETTINGS_REGISTRY,
  SettingDirection,
  SettingOwner,
  settingConfigValue,
  settingStoredValue,
} from "@wa-agent/contracts";
import { describe, expect, it } from "vitest";
import { diffConfigs, KEY_CLASSIFICATION } from "../../src/agent/human-gate/config-diff.js";
import { WaError } from "../../src/core/types.js";
import type { AssistantConfig } from "../../src/policy/index.js";
import {
  defaultPolicyConfig,
  getConfigPath,
  parseAssistantConfig,
  setConfigPath,
} from "../../src/policy/index.js";
import { serviceHarness } from "./service-harness.js";

const entries = SETTINGS_REGISTRY.filter((entry) => entry.owner === SettingOwner.Assistant);
const policy = defaultPolicyConfig("/tmp/state");

function configWith(key: string, value: number | null): AssistantConfig {
  const config = parseAssistantConfig({});
  const entry = entries.find((candidate) => candidate.key === key);
  // A switch is the number 1 or 0 in the registry and a boolean in the configuration.
  setConfigPath(config, "assistant", key, entry === undefined ? value : settingConfigValue(entry, value));
  return config;
}

/** "looser", "tighter" or "neutral" (the table reports only the first two) for a change of one key. */
function directionOf(key: string, from: number | null, to: number | null): "looser" | "tighter" | "neutral" {
  const diff = diffConfigs(
    { policy, assistant: configWith(key, from) },
    { policy, assistant: configWith(key, to) },
  );
  const found = diff.changes.find((change) => change.path === key);
  expect(diff.changes.filter((change) => change.path !== key)).toEqual([]);
  return found?.direction ?? "neutral";
}

/** The value a key has when the file does not mention it (the schema's own default). */
function schemaValue(key: string): number | null {
  const entry = entries.find((candidate) => candidate.key === key);
  const value = getConfigPath(parseAssistantConfig({}), "assistant", key);
  return entry === undefined ? null : settingStoredValue(entry, value);
}

describe("AC-O-67: the registry against the code", () => {
  it("Given the registry, When listing the assistant keys, Then every one exists in the schema and in the gate's classification table", () => {
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(entry.key in KEY_CLASSIFICATION, entry.key).toBe(true);
      expect(getConfigPath(parseAssistantConfig({}), "assistant", entry.key) !== undefined, entry.key).toBe(
        true,
      );
    }
  });

  it("Given each key, When comparing its default with the schema's, Then they agree (the daily limit keeps 5 for a file that lacks it)", () => {
    for (const entry of entries) {
      const expected = entry.schemaFallback !== undefined ? entry.schemaFallback : entry.default;
      expect(schemaValue(entry.key), entry.key).toBe(expected);
    }
    const daily = entries.find((entry) => entry.key === "assistant.limits.dailyBudgetUsd");
    expect(daily).toMatchObject({ default: null, schemaFallback: 5 });
  });

  it("Given each key with a direction, When its value changes, Then the gate classifies it as the registry says", () => {
    for (const entry of entries) {
      // A start inside the range: the default, or the schema's value when the default is off.
      const start = entry.default ?? schemaValue(entry.key) ?? entry.max / 2;
      const up = Math.min(entry.max, start + 1);
      const down = Math.max(entry.min, start - 1);
      if (entry.direction === SettingDirection.Neutral) {
        if (up !== start) expect(directionOf(entry.key, start, up), `${entry.key} up`).toBe("neutral");
        if (down !== start) expect(directionOf(entry.key, start, down), `${entry.key} down`).toBe("neutral");
        if (entry.offAllowed) {
          expect(directionOf(entry.key, start, null), `${entry.key} off`).toBe("neutral");
          expect(directionOf(entry.key, null, start), `${entry.key} on`).toBe("neutral");
        }
        continue;
      }
      expect(up, `${entry.key} has room to go up`).toBeGreaterThan(start);
      expect(directionOf(entry.key, start, up), `${entry.key} up`).toBe("looser");
      if (down !== start) expect(directionOf(entry.key, start, down), `${entry.key} down`).toBe("tighter");
      if (entry.direction === SettingDirection.OffOrRaiseAsksCode) {
        expect(entry.offAllowed, `${entry.key} can be turned off`).toBe(true);
        expect(directionOf(entry.key, start, null), `${entry.key} off`).toBe("looser");
        expect(directionOf(entry.key, null, start), `${entry.key} on`).toBe("tighter");
      } else {
        expect(entry.offAllowed, `${entry.key} cannot be turned off`).toBe(false);
      }
    }
  });

  it("Given each key, When a value outside its range, a fraction where it must be whole, or off where it cannot be comes, Then the registry refuses it", () => {
    for (const entry of entries) {
      expect(checkSettingValue(entry, entry.min - 1), `${entry.key} below`).toBe("out-of-range");
      expect(checkSettingValue(entry, entry.max + 1), `${entry.key} above`).toBe("out-of-range");
      expect(checkSettingValue(entry, entry.min), `${entry.key} at min`).toBe("ok");
      expect(checkSettingValue(entry, entry.max), `${entry.key} at max`).toBe("ok");
      expect(checkSettingValue(entry, null), `${entry.key} default`).toBe("ok");
      expect(checkSettingValue(entry, SETTING_OFF), `${entry.key} off`).toBe(
        entry.offAllowed ? "ok" : "off-not-allowed",
      );
      if (!isDecimalUnit(entry.unit)) {
        expect(checkSettingValue(entry, entry.min + 0.5), `${entry.key} fraction`).toBe("out-of-range");
      }
      expect(checkSettingValue(entry, Number.NaN), `${entry.key} NaN`).toBe("out-of-range");
    }
  });

  it("Given each key, When the schema is asked for the ends of the screen's range, Then it accepts them (the screen is narrower than the schema, never wider)", () => {
    for (const entry of entries) {
      for (const value of [entry.min, entry.max])
        expect(() => configWith(entry.key, value), `${entry.key} ${value}`).not.toThrow();
      // The schema must also keep the last word: it validates the whole configuration again on a proposal.
      const unreachable = isDecimalUnit(entry.unit) ? -1 : 0.5;
      expect(() =>
        parseAssistantConfig(
          Object.fromEntries([
            [entry.key.split(".")[1], { [entry.key.split(".")[2] as string]: unreachable }],
          ]),
        ),
      ).toThrow(WaError);
    }
  });

  it("Given each key, When a request is proposed outside its range, Then it is refused as invalid input and nothing is written", async () => {
    for (const entry of entries) {
      const h = serviceHarness();
      const version = (await h.service.get()).version;
      for (const bad of [entry.min - 1, entry.max + 1]) {
        await expect(
          h.service.propose({ expectedVersion: version, changes: { [entry.key]: bad } as never }),
          `${entry.key} ${bad}`,
        ).rejects.toMatchObject({
          code: "INVALID_INPUT",
          details: { reason: "invalid_value", key: entry.key },
        });
      }
      expect(h.commits, entry.key).toEqual([]);
    }
  });
});
