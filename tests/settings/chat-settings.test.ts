/**
 * AC-C-59: the settings of the chat phases (spec section 5). Each key has the default, range, application time and
 * direction the table gives; a value outside the range is refused by the strict schema and by the registry; the keys
 * the table marks as loosening are held for the authenticator code, the others apply at once; the switch
 * `assistant.webChannel.enabled` is off by default, is a loosening to turn on and is shown read only (it is not a
 * registered key, so the propose route refuses it).
 */
import { checkSettingValue, SETTING_OFF, type SettingEntry, settingEntry } from "@wa-agent/contracts";
import { describe, expect, it } from "vitest";
import { diffConfigs, KEY_CLASSIFICATION } from "../../src/agent/human-gate/config-diff.js";
import { defaultPolicyConfig, getConfigPath, parseAssistantConfig } from "../../src/policy/index.js";
import { readOnlyItems } from "../../src/settings/read-only.js";
import { stateOf } from "../../src/settings/values.js";
import { serviceHarness } from "./service-harness.js";

interface Row {
  key: string;
  default: number | boolean | null;
  min: number;
  max: number;
  off: boolean;
  applies: string;
  direction: "raising-asks-code" | "neutral";
}

/** The table of spec section 5, minus `enabled` (a switch, below). Percent of the window is of the model's context. */
const TABLE: Row[] = [
  {
    key: "assistant.webChannel.approvalFallbackSec",
    default: 60,
    min: 15,
    max: 600,
    off: true,
    applies: "at-once",
    direction: "neutral",
  },
  {
    key: "assistant.webChannel.maxImageMb",
    default: 10,
    min: 1,
    max: 25,
    off: false,
    applies: "at-once",
    direction: "raising-asks-code",
  },
  {
    key: "assistant.webChannel.maxDocumentMb",
    default: 25,
    min: 1,
    max: 64,
    off: false,
    applies: "at-once",
    direction: "raising-asks-code",
  },
  {
    key: "assistant.webChannel.fileQuotaGb",
    default: 5,
    min: 0.5,
    max: 50,
    off: false,
    applies: "at-once",
    direction: "neutral",
  },
  {
    key: "assistant.webChannel.fileWarnPercent",
    default: 80,
    min: 50,
    max: 100,
    off: false,
    applies: "at-once",
    direction: "neutral",
  },
  {
    key: "assistant.session.rotateAtContextPercent",
    default: 60,
    min: 40,
    max: 85,
    off: false,
    applies: "next-reply",
    direction: "neutral",
  },
  {
    key: "assistant.continuity.recentMessages",
    default: 20,
    min: 5,
    max: 50,
    off: false,
    applies: "next-rotation",
    direction: "neutral",
  },
  {
    key: "assistant.continuity.maxSummaryChars",
    default: 3000,
    min: 1000,
    max: 8000,
    off: false,
    applies: "next-rotation",
    direction: "neutral",
  },
  {
    key: "assistant.continuity.inWhatsapp",
    default: true,
    min: 0,
    max: 1,
    off: false,
    applies: "next-rotation",
    direction: "neutral",
  },
];

const policy = defaultPolicyConfig("/tmp/state");

/** A configuration object with the key set the way the file spells it (a number, a boolean or null). */
function rawWith(key: string, value: unknown): Record<string, unknown> {
  const [, section, name] = key.split(".") as [string, string, string];
  return { [section]: { [name]: value } };
}

function directionOf(key: string, before: unknown, after: unknown): "looser" | "tighter" | "neutral" {
  const diff = diffConfigs(
    { policy, assistant: parseAssistantConfig(rawWith(key, before)) },
    { policy, assistant: parseAssistantConfig(rawWith(key, after)) },
  );
  expect(diff.changes.filter((change) => change.path !== key)).toEqual([]);
  return diff.changes.find((change) => change.path === key)?.direction ?? "neutral";
}

describe("AC-C-59: the keys of the chat phases", () => {
  it.each(TABLE)(
    "Given $key, When read from the registry and the schema, Then default, range, application time and direction are the table's",
    (row) => {
      const entry = settingEntry(row.key) as SettingEntry;
      expect(entry, row.key).toBeDefined();
      expect({
        default: typeof row.default === "boolean" ? (row.default ? 1 : 0) : row.default,
        min: row.min,
        max: row.max,
        off: row.off,
        applies: row.applies,
        direction: row.direction,
      }).toEqual({
        default: entry.default,
        min: entry.min,
        max: entry.max,
        off: entry.offAllowed,
        applies: entry.applies,
        direction: entry.direction,
      });
      expect(getConfigPath(parseAssistantConfig({}), "assistant", row.key)).toBe(row.default);
      expect(row.key in KEY_CLASSIFICATION).toBe(true);
    },
  );

  it.each(TABLE.filter((row) => typeof row.default !== "boolean"))(
    "Given $key, When a value outside the range is given, Then the schema and the registry refuse it; the ends are accepted",
    (row) => {
      const entry = settingEntry(row.key) as SettingEntry;
      for (const value of [row.min, row.max]) {
        expect(() => parseAssistantConfig(rawWith(row.key, value)), `${row.key} ${value}`).not.toThrow();
        expect(checkSettingValue(entry, value)).toBe("ok");
      }
      const below = row.min < 1 ? row.min - 0.25 : row.min - 1;
      for (const value of [below, row.max + 1]) {
        expect(() => parseAssistantConfig(rawWith(row.key, value)), `${row.key} ${value}`).toThrow();
        expect(checkSettingValue(entry, value)).toBe("out-of-range");
      }
      expect(checkSettingValue(entry, SETTING_OFF)).toBe(row.off ? "ok" : "off-not-allowed");
    },
  );

  it("Given the fallback delay, When it is null, Then the schema accepts it (never fall back to WhatsApp); the other keys refuse null", () => {
    expect(() =>
      parseAssistantConfig(rawWith("assistant.webChannel.approvalFallbackSec", null)),
    ).not.toThrow();
    expect(() => parseAssistantConfig(rawWith("assistant.webChannel.maxImageMb", null))).toThrow();
  });

  it("Given the file quota, When a fraction is given, Then it is accepted (decimals), and a count refuses it", () => {
    const quota = settingEntry("assistant.webChannel.fileQuotaGb") as SettingEntry;
    expect(checkSettingValue(quota, 0.5)).toBe("ok");
    expect(checkSettingValue(quota, 2.25)).toBe("ok");
    const images = settingEntry("assistant.webChannel.maxImageMb") as SettingEntry;
    expect(checkSettingValue(images, 2.5)).toBe("out-of-range");
    expect(() => parseAssistantConfig(rawWith("assistant.continuity.recentMessages", 20.5))).toThrow();
  });

  it("Given the strict sections, When a key the table does not have is given, Then it is refused", () => {
    expect(() => parseAssistantConfig({ webChannel: { sendToEveryone: true } })).toThrow();
    expect(() => parseAssistantConfig({ continuity: { summarizeEverything: true } })).toThrow();
  });

  it.each(TABLE)(
    "Given $key, When raised and lowered, Then the gate classifies it as the table says",
    (row) => {
      if (typeof row.default === "boolean") {
        // A switch with no direction: both ways are neutral.
        expect(directionOf(row.key, true, false)).toBe("neutral");
        expect(directionOf(row.key, false, true)).toBe("neutral");
        return;
      }
      const start = row.default as number;
      const up = Math.max(row.max, start);
      const down = Math.min(row.min, start);
      if (row.direction === "raising-asks-code") {
        expect(directionOf(row.key, start, up)).toBe("looser");
        expect(directionOf(row.key, start, down)).toBe("tighter");
      } else {
        expect(directionOf(row.key, start, up)).toBe("neutral");
        expect(directionOf(row.key, start, down)).toBe("neutral");
      }
    },
  );

  it("Given the fallback delay, When it goes to never and back, Then both are neutral", () => {
    const key = "assistant.webChannel.approvalFallbackSec";
    expect(directionOf(key, 60, null)).toBe("neutral");
    expect(directionOf(key, null, 60)).toBe("neutral");
  });
});

describe("assistant.webChannel.enabled", () => {
  it("Given a configuration without the key, When parsed, Then the web channel is off", () => {
    expect(parseAssistantConfig({}).webChannel.enabled).toBe(false);
    expect(parseAssistantConfig({ webChannel: {} }).webChannel.enabled).toBe(false);
  });

  it("Given the switch, When turned on, Then the gate calls it looser (it asks for the code); turned off, tighter", () => {
    expect(directionOf("assistant.webChannel.enabled", false, true)).toBe("looser");
    expect(directionOf("assistant.webChannel.enabled", true, false)).toBe("tighter");
    const on = diffConfigs(
      { policy, assistant: parseAssistantConfig({}) },
      { policy, assistant: parseAssistantConfig({ webChannel: { enabled: true } }) },
    );
    expect(on.requiresGate).toBe(true);
  });

  it("Given the switch, When looked up in the registry, Then it is not a registered key: the screen shows it read only", async () => {
    expect(settingEntry("assistant.webChannel.enabled")).toBeUndefined();
    const h = serviceHarness();
    const { version } = await h.service.get();
    await expect(
      h.service.propose({
        expectedVersion: version,
        changes: { "assistant.webChannel.enabled": 1 } as never,
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT", details: { reason: "invalid_value" } });
    expect(h.commits).toEqual([]);
  });

  it("Given the web channel off and on, When the read-only items are built, Then the screen shows its state", () => {
    const item = (enabled: boolean) =>
      readOnlyItems(policy, parseAssistantConfig({ webChannel: { enabled } })).find(
        (entry) => entry.id === "web_channel",
      );
    expect(item(false)?.value).toBe("off");
    expect(item(true)?.value).toBe("on");
  });
});

describe("the chat keys through the Settings service", () => {
  it("Given the screen's read, When the state is built, Then every chat key is there with the registry's range and the switch reads 1", async () => {
    const values = stateOf(parseAssistantConfig({}));
    for (const row of TABLE) {
      expect(values[row.key], row.key).toMatchObject({ min: row.min, max: row.max, offAllowed: row.off });
    }
    expect(values["assistant.continuity.inWhatsapp"]?.value).toBe(1);
    expect(values["assistant.webChannel.approvalFallbackSec"]?.value).toBe(60);
  });

  it("Given a raise of the document limit, When proposed, Then it is held for the code; once confirmed it is applied", async () => {
    const h = serviceHarness();
    const { version } = await h.service.get();
    const held = await h.service.propose({
      expectedVersion: version,
      changes: { "assistant.webChannel.maxDocumentMb": 40 },
    });
    expect(held.applied).toEqual([]);
    expect(held.pending?.loosening).toEqual([
      { key: "assistant.webChannel.maxDocumentMb", from: 25, to: 40 },
    ]);
    expect(h.commits).toEqual([]);

    await h.service.confirm({ confirmationId: held.pending?.confirmationId ?? "", code: "123456" });

    expect(h.state.approved.assistant.webChannel.maxDocumentMb).toBe(40);
  });

  it("Given a lowering of the image limit and neutral changes, When proposed, Then they apply at once with no code", async () => {
    const h = serviceHarness();
    const { version } = await h.service.get();
    const result = await h.service.propose({
      expectedVersion: version,
      changes: {
        "assistant.webChannel.maxImageMb": 5,
        "assistant.webChannel.fileQuotaGb": 0.5,
        "assistant.webChannel.approvalFallbackSec": SETTING_OFF,
        "assistant.session.rotateAtContextPercent": 70,
      },
    });
    expect(result.pending).toBeNull();
    expect(result.applied).toHaveLength(4);
    const next = h.state.approved.assistant;
    expect(next.webChannel).toMatchObject({ maxImageMb: 5, fileQuotaGb: 0.5, approvalFallbackSec: null });
    expect(next.session.rotateAtContextPercent).toBe(70);
    expect(h.codes).toEqual([]);
  });

  it("Given the WhatsApp summary switch, When turned off and back to the default, Then the file keeps a boolean and the screen a 1 or 0", async () => {
    const h = serviceHarness();
    let version = (await h.service.get()).version;
    await h.service.propose({ expectedVersion: version, changes: { "assistant.continuity.inWhatsapp": 0 } });
    expect(h.state.approved.assistant.continuity.inWhatsapp).toBe(false);
    expect(stateOf(h.state.approved.assistant)["assistant.continuity.inWhatsapp"]?.value).toBe(0);

    version = (await h.service.get()).version;
    await h.service.propose({
      expectedVersion: version,
      changes: { "assistant.continuity.inWhatsapp": null },
    });
    expect(h.state.approved.assistant.continuity.inWhatsapp).toBe(true);
    expect(h.codes).toEqual([]);
  });

  it("Given a value that is not 0 or 1 for the switch, When proposed, Then it is refused", async () => {
    const h = serviceHarness();
    const { version } = await h.service.get();
    await expect(
      h.service.propose({ expectedVersion: version, changes: { "assistant.continuity.inWhatsapp": 2 } }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });
});
