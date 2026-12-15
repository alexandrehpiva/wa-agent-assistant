import { describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  accountUsageOutputSchema,
  agentTurnStatsOutputSchema,
  assistantConfigCancelInputSchema,
  assistantConfigConfirmInputSchema,
  assistantConfigGetOutputSchema,
  assistantConfigProposeInputSchema,
  assistantConfigProposeOutputSchema,
  checkSettingValue,
  dutyQuerySchema,
  dutyResponseSchema,
  isDecimalUnit,
  SETTINGS_REGISTRY,
  SETTINGS_ROUTES,
  type SettingEntry,
  type SettingState,
  settingConfigValue,
  settingEntry,
  settingStoredValue,
  settingsHistoryResponseSchema,
  settingsPanelPatchBodySchema,
  settingsPanelPatchResponseSchema,
  settingsResponseSchema,
} from "../src/index.js";
import { roundTrip } from "./round-trip.js";

/** Written out from spec section 10.3, not read from the registry. */
const SPEC: Record<
  string,
  { default: number | null; min: number; max: number; off: boolean; applies: string; rule: string }
> = {
  "assistant.limits.runsPerHour": {
    default: 20,
    min: 1,
    max: 10000,
    off: false,
    applies: "at-once",
    rule: "raising-asks-code",
  },
  "assistant.limits.dailyBudgetUsd": {
    default: null,
    min: 1,
    max: 500,
    off: true,
    applies: "at-once",
    rule: "off-or-raise-asks-code",
  },
  "assistant.runner.maxBudgetUsdPerRun": {
    default: null,
    min: 0.5,
    max: 50,
    off: true,
    applies: "at-once",
    rule: "off-or-raise-asks-code",
  },
  "assistant.limits.repliesPerMinute": {
    default: 12,
    min: 1,
    max: 600,
    off: false,
    applies: "at-once",
    rule: "raising-asks-code",
  },
  "assistant.limits.circuitBreakerFailures": {
    default: 3,
    min: 1,
    max: 100,
    off: false,
    applies: "at-once",
    rule: "raising-asks-code",
  },
  "assistant.runner.maxTurns": {
    default: 250,
    min: 10,
    max: 2000,
    off: false,
    applies: "next-reply",
    rule: "raising-asks-code",
  },
  "assistant.runner.wallClockSec": {
    default: 600,
    min: 60,
    max: 7200,
    off: false,
    applies: "next-reply",
    rule: "raising-asks-code",
  },
  "assistant.runner.idleSec": {
    default: 120,
    min: 30,
    max: 1800,
    off: false,
    applies: "next-reply",
    rule: "raising-asks-code",
  },
  "assistant.trigger.maxQueue": {
    default: 5,
    min: 1,
    max: 100,
    off: false,
    applies: "at-once",
    rule: "raising-asks-code",
  },
  "assistant.trigger.maxRequestAgeSec": {
    default: 300,
    min: 1,
    max: 86_400,
    off: false,
    applies: "at-once",
    rule: "raising-asks-code",
  },
  "assistant.approvals.ttlSec": {
    default: 3600,
    min: 60,
    max: 7200,
    off: false,
    applies: "next-card",
    rule: "raising-asks-code",
  },
  "assistant.session.rotateAfterTurns": {
    default: 40,
    min: 5,
    max: 1000,
    off: false,
    applies: "next-rotation",
    rule: "neutral",
  },
  "assistant.session.rotateAfterIdleHours": {
    default: 12,
    min: 1,
    max: 720,
    off: false,
    applies: "next-rotation",
    rule: "neutral",
  },
  "assistant.alerts.planUsagePercent": {
    default: 80,
    min: 50,
    max: 100,
    off: true,
    applies: "at-once",
    rule: "neutral",
  },
  "assistant.alerts.dailyTurns": {
    default: 150,
    min: 20,
    max: 20000,
    off: true,
    applies: "at-once",
    rule: "neutral",
  },
  "panel.organizeStepsPerHour": {
    default: 60,
    min: 0,
    max: 300,
    off: false,
    applies: "at-once",
    rule: "neutral",
  },
  "panel.undoToastSeconds": { default: 10, min: 5, max: 30, off: false, applies: "at-once", rule: "neutral" },
  // The chat keys, written out from the chat spec section 5 (`assistant.webChannel.enabled` is not registered: it is read only).
  "assistant.webChannel.approvalFallbackSec": {
    default: 60,
    min: 15,
    max: 600,
    off: true,
    applies: "at-once",
    rule: "neutral",
  },
  "assistant.webChannel.maxImageMb": {
    default: 10,
    min: 1,
    max: 25,
    off: false,
    applies: "at-once",
    rule: "raising-asks-code",
  },
  "assistant.webChannel.maxDocumentMb": {
    default: 25,
    min: 1,
    max: 64,
    off: false,
    applies: "at-once",
    rule: "raising-asks-code",
  },
  "assistant.webChannel.fileQuotaGb": {
    default: 5,
    min: 0.5,
    max: 50,
    off: false,
    applies: "at-once",
    rule: "neutral",
  },
  "assistant.webChannel.fileWarnPercent": {
    default: 80,
    min: 50,
    max: 100,
    off: false,
    applies: "at-once",
    rule: "neutral",
  },
  "assistant.session.rotateAtContextPercent": {
    default: 60,
    min: 40,
    max: 85,
    off: false,
    applies: "next-reply",
    rule: "neutral",
  },
  "assistant.continuity.recentMessages": {
    default: 20,
    min: 5,
    max: 50,
    off: false,
    applies: "next-rotation",
    rule: "neutral",
  },
  "assistant.continuity.maxSummaryChars": {
    default: 3000,
    min: 1000,
    max: 8000,
    off: false,
    applies: "next-rotation",
    rule: "neutral",
  },
  // A switch: 1 is on, 0 is off.
  "assistant.continuity.inWhatsapp": {
    default: 1,
    min: 0,
    max: 1,
    off: false,
    applies: "next-rotation",
    rule: "neutral",
  },
  "assistant.taintJudge.enabled": {
    default: 0,
    min: 0,
    max: 1,
    off: false,
    applies: "at-once",
    rule: "raising-asks-code",
  },
  "assistant.taintJudge.timeoutSec": {
    default: 25,
    min: 1,
    max: 120,
    off: false,
    applies: "at-once",
    rule: "neutral",
  },
  "assistant.taintJudge.maxConcurrent": {
    default: 2,
    min: 1,
    max: 8,
    off: false,
    applies: "at-once",
    rule: "neutral",
  },
  "assistant.taintJudge.maxItemsPerTurn": {
    default: 12,
    min: 1,
    max: 50,
    off: false,
    applies: "at-once",
    rule: "neutral",
  },
  "assistant.taintJudge.maxChars": {
    default: 1_600_000,
    min: 500,
    max: 4_000_000,
    off: false,
    applies: "at-once",
    rule: "neutral",
  },
  "assistant.taintJudge.cacheMinutes": {
    default: 720,
    min: 1,
    max: 10_080,
    off: false,
    applies: "at-once",
    rule: "neutral",
  },
  "assistant.taintJudge.cacheEntries": {
    default: 500,
    min: 1,
    max: 5000,
    off: false,
    applies: "at-once",
    rule: "neutral",
  },
};

describe("settings registry", () => {
  it("Given the registry, When its keys are listed, Then they are the ones of the specs (the Settings area, the chat and the content judge) with no repeats", () => {
    const keys = SETTINGS_REGISTRY.map((e) => e.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect([...keys].sort()).toEqual(Object.keys(SPEC).sort());
  });

  it.each(Object.entries(SPEC))(
    "Given %s, When read, Then default, range, application time, rule and off match the spec",
    (key, spec) => {
      const entry = settingEntry(key) as SettingEntry;
      expect(entry).toBeDefined();
      expect({
        default: entry.default,
        min: entry.min,
        max: entry.max,
        off: entry.offAllowed,
        applies: entry.applies,
        rule: entry.direction,
      }).toEqual(spec);
      expect(entry.owner).toBe(key.startsWith("panel.") ? "panel" : "assistant");
    },
  );

  it("Given each entry, When checked, Then the default lies inside the range (or is off where off is allowed)", () => {
    for (const entry of SETTINGS_REGISTRY) {
      expect(entry.min).toBeLessThanOrEqual(entry.max);
      if (entry.default === null) expect(entry.offAllowed).toBe(true);
      else {
        expect(entry.default).toBeGreaterThanOrEqual(entry.min);
        expect(entry.default).toBeLessThanOrEqual(entry.max);
      }
    }
  });

  it("Given the daily dollar limit, When read, Then the default is off and the schema fallback stays 5", () => {
    const entry = settingEntry("assistant.limits.dailyBudgetUsd");
    expect(entry?.default).toBeNull();
    expect(entry?.schemaFallback).toBe(5);
    expect(SETTINGS_REGISTRY.filter((e) => e.schemaFallback !== undefined)).toHaveLength(1);
  });

  it("Given the new keys of this phase, When looked up, Then they are registered", () => {
    for (const key of [
      "assistant.alerts.planUsagePercent",
      "assistant.alerts.dailyTurns",
      "panel.organizeStepsPerHour",
      "panel.undoToastSeconds",
    ]) {
      expect(settingEntry(key)).toBeDefined();
    }
    // The chat keys are registered, except the web channel switch: the screen shows it read only.
    expect(settingEntry("assistant.webChannel.maxImageMb")).toBeDefined();
    expect(settingEntry("assistant.webChannel.enabled")).toBeUndefined();
  });

  it("Given the roomy ceilings, When a value at the new maximum or one above is checked, Then the maximum is accepted and one above is refused", () => {
    const ceilings: Record<string, number> = {
      "assistant.limits.runsPerHour": 10000,
      "assistant.limits.repliesPerMinute": 600,
      "assistant.limits.circuitBreakerFailures": 100,
      "assistant.runner.maxTurns": 2000,
      "assistant.runner.wallClockSec": 7200,
      "assistant.runner.idleSec": 1800,
      "assistant.alerts.dailyTurns": 20000,
      "assistant.trigger.maxQueue": 100,
      "assistant.trigger.maxRequestAgeSec": 86400,
    };
    for (const [key, max] of Object.entries(ceilings)) {
      const entry = settingEntry(key) as SettingEntry;
      expect(checkSettingValue(entry, max)).toBe("ok");
      expect(checkSettingValue(entry, max + 1)).toBe("out-of-range");
    }
  });

  it("Given the file quota and a switch, When values are checked, Then gigabytes take decimals and the switch takes 0 or 1 only", () => {
    const quota = settingEntry("assistant.webChannel.fileQuotaGb") as SettingEntry;
    expect(isDecimalUnit(quota.unit)).toBe(true);
    expect(checkSettingValue(quota, 0.5)).toBe("ok");
    expect(checkSettingValue(quota, 0.4)).toBe("out-of-range");
    const images = settingEntry("assistant.webChannel.maxImageMb") as SettingEntry;
    expect(isDecimalUnit(images.unit)).toBe(false);
    expect(checkSettingValue(images, 1.5)).toBe("out-of-range");
    const flag = settingEntry("assistant.continuity.inWhatsapp") as SettingEntry;
    expect([0, 1].map((v) => checkSettingValue(flag, v))).toEqual(["ok", "ok"]);
    expect([-1, 2, 0.5].map((v) => checkSettingValue(flag, v))).toEqual([
      "out-of-range",
      "out-of-range",
      "out-of-range",
    ]);
  });

  it("Given a switch, When converted between the screen's number and the file's boolean, Then it round trips; a plain number is untouched", () => {
    const flag = settingEntry("assistant.continuity.inWhatsapp") as SettingEntry;
    expect(settingConfigValue(flag, 1)).toBe(true);
    expect(settingConfigValue(flag, 0)).toBe(false);
    expect(settingStoredValue(flag, true)).toBe(1);
    expect(settingStoredValue(flag, false)).toBe(0);
    const plain = settingEntry("assistant.limits.runsPerHour") as SettingEntry;
    expect(settingConfigValue(plain, 20)).toBe(20);
    expect(settingStoredValue(plain, 20)).toBe(20);
    expect(settingStoredValue(plain, null)).toBeNull();
  });

  it("Given values around each range, When checked, Then inside is ok, outside is refused, off only where allowed", () => {
    for (const entry of SETTINGS_REGISTRY) {
      expect(checkSettingValue(entry, entry.min)).toBe("ok");
      expect(checkSettingValue(entry, entry.max)).toBe("ok");
      expect(checkSettingValue(entry, entry.max + 1)).toBe("out-of-range");
      expect(checkSettingValue(entry, entry.min - 1)).toBe("out-of-range");
      expect(checkSettingValue(entry, null)).toBe("ok");
      expect(checkSettingValue(entry, "off")).toBe(entry.offAllowed ? "ok" : "off-not-allowed");
      expect(checkSettingValue(entry, Number.NaN)).toBe("out-of-range");
    }
  });

  it("Given a count setting, When given a decimal, Then it is refused; a dollar limit takes decimals", () => {
    expect(checkSettingValue(settingEntry("assistant.limits.runsPerHour") as SettingEntry, 20.5)).toBe(
      "out-of-range",
    );
    expect(checkSettingValue(settingEntry("assistant.limits.dailyBudgetUsd") as SettingEntry, 2.5)).toBe(
      "ok",
    );
    expect(checkSettingValue(settingEntry("assistant.runner.maxBudgetUsdPerRun") as SettingEntry, 0.5)).toBe(
      "ok",
    );
  });
});

const state: SettingState = {
  value: 20,
  default: 20,
  min: 1,
  max: 120,
  offAllowed: false,
  unit: "per-hour",
  applies: "at-once",
  rule: "raising-asks-code",
  section: "limits",
};
const usage = {
  label: "main",
  fiveHourPercent: 42.5,
  weeklyPercent: null,
  blocked: false,
  measuredAt: 1_700_000_000_000,
};

const cases: Array<[string, z.ZodType, unknown]> = [
  [
    "assistantConfigGetOutputSchema",
    assistantConfigGetOutputSchema,
    { version: "r1", values: { "assistant.limits.runsPerHour": state } },
  ],
  [
    "assistantConfigProposeInputSchema",
    assistantConfigProposeInputSchema,
    {
      expectedVersion: "r1",
      changes: {
        "assistant.limits.runsPerHour": 10,
        "assistant.alerts.dailyTurns": "off",
        "assistant.runner.idleSec": null,
      },
    },
  ],
  [
    "assistantConfigProposeOutputSchema (applied)",
    assistantConfigProposeOutputSchema,
    { applied: ["assistant.limits.runsPerHour"], pending: null },
  ],
  [
    "assistantConfigProposeOutputSchema (held)",
    assistantConfigProposeOutputSchema,
    {
      applied: [],
      pending: {
        confirmationId: "k1",
        loosening: [{ key: "assistant.limits.runsPerHour", from: 20, to: 40 }],
        expiresAt: 1_700_000_600_000,
      },
    },
  ],
  [
    "assistantConfigConfirmInputSchema",
    assistantConfigConfirmInputSchema,
    { confirmationId: "k1", code: "123456" },
  ],
  ["assistantConfigCancelInputSchema", assistantConfigCancelInputSchema, { confirmationId: "k1" }],
  ["accountUsageOutputSchema", accountUsageOutputSchema, { available: true, accounts: [usage] }],
  ["accountUsageOutputSchema (absent)", accountUsageOutputSchema, { available: false, accounts: [] }],
  [
    "agentTurnStatsOutputSchema",
    agentTurnStatsOutputSchema,
    { turns: [{ turnId: "t1", at: 1, channel: "whatsapp", panelWriteCalls: 2 }] },
  ],
  [
    "settingsResponseSchema",
    settingsResponseSchema,
    {
      assistant: { version: "r1", values: { "assistant.limits.runsPerHour": state } },
      panel: { version: 3, values: {} },
      readOnly: [
        { id: "send_policy", value: "allowlist", details: { recipients: 2, groups: 0 } },
        { id: "web_channel", value: false },
      ],
      usage: { accounts: [usage] },
    },
  ],
  [
    "settingsPanelPatchBodySchema",
    settingsPanelPatchBodySchema,
    { expectedVersion: 3, changes: { "panel.undoToastSeconds": 15, "panel.organizeStepsPerHour": null } },
  ],
  [
    "settingsPanelPatchResponseSchema",
    settingsPanelPatchResponseSchema,
    { applied: ["panel.undoToastSeconds"], version: 4 },
  ],
  [
    "settingsHistoryResponseSchema",
    settingsHistoryResponseSchema,
    {
      changes: [
        {
          id: "h1",
          at: 1,
          scope: "assistant",
          key: "assistant.limits.runsPerHour",
          from: 20,
          to: 10,
          confirmedWithCode: false,
        },
      ],
    },
  ],
  [
    "dutyResponseSchema",
    dutyResponseSchema,
    {
      weeks: [
        {
          weekStart: 1_700_000_000_000,
          turns: 40,
          turnsWithPanelWrite: 12,
          turnsWithChange: 20,
          classifierCorrections: 1,
          correctionRate: 0.05,
        },
        {
          weekStart: 1,
          turns: 0,
          turnsWithPanelWrite: 0,
          turnsWithChange: 0,
          classifierCorrections: 0,
          correctionRate: null,
        },
      ],
    },
  ],
];

describe("settings routes: round trip", () => {
  it.each(cases)(
    "Given a valid %s value, When it crosses JSON, Then it parses to the same value",
    (_n, schema, value) => {
      expect(roundTrip(schema, value)).toEqual(value);
    },
  );

  it("Given the duty query, When weeks is a string, Then it is read as a number within 1 to 26", () => {
    expect(dutyQuerySchema.parse({ weeks: "4" }).weeks).toBe(4);
    expect(dutyQuerySchema.safeParse({ weeks: "27" }).success).toBe(false);
    expect(dutyQuerySchema.safeParse({ weeks: "0" }).success).toBe(false);
  });

  it("Given the routes of the Settings area, When listed, Then they are the ones of spec section 10 and the light read of the panel's own values", () => {
    expect(
      Object.values(SETTINGS_ROUTES)
        .map((r) => `${r.method} ${r.path}`)
        .sort(),
    ).toEqual(
      [
        "GET /api/settings",
        "PATCH /api/settings/assistant",
        "POST /api/settings/assistant/confirm",
        "POST /api/settings/assistant/cancel",
        "GET /api/settings/panel",
        "PATCH /api/settings/panel",
        "GET /api/settings/history",
        "GET /api/health/duty",
      ].sort(),
    );
  });
});

describe("settings routes: what is refused", () => {
  it("Given a change for a key that is not registered, or for the other owner, When parsed, Then it is refused", () => {
    const propose = (changes: unknown) =>
      assistantConfigProposeInputSchema.safeParse({ expectedVersion: "r1", changes }).success;
    expect(propose({ "assistant.limits.runsPerHour": 10 })).toBe(true);
    expect(propose({ "assistant.runner.allowBash": true })).toBe(false);
    expect(propose({ "panel.undoToastSeconds": 10 })).toBe(false);
    expect(propose({})).toBe(false);
    expect(
      settingsPanelPatchBodySchema.safeParse({
        expectedVersion: 1,
        changes: { "assistant.limits.runsPerHour": 10 },
      }).success,
    ).toBe(false);
    expect(settingsPanelPatchBodySchema.safeParse({ expectedVersion: 1, changes: {} }).success).toBe(false);
  });

  it("Given a change value that is not a number, off or null, When parsed, Then it is refused", () => {
    expect(
      assistantConfigProposeInputSchema.safeParse({
        expectedVersion: "r1",
        changes: { "assistant.limits.runsPerHour": "10" },
      }).success,
    ).toBe(false);
    expect(
      assistantConfigProposeInputSchema.safeParse({
        expectedVersion: "r1",
        changes: { "assistant.limits.runsPerHour": true },
      }).success,
    ).toBe(false);
  });

  it("Given a confirm without a code or an id, or with a long code, When parsed, Then it is refused", () => {
    expect(assistantConfigConfirmInputSchema.safeParse({ confirmationId: "k" }).success).toBe(false);
    expect(assistantConfigConfirmInputSchema.safeParse({ code: "1" }).success).toBe(false);
    expect(
      assistantConfigConfirmInputSchema.safeParse({ confirmationId: "k", code: "1".repeat(65) }).success,
    ).toBe(false);
  });

  it("Given a held confirmation with no loosening, When parsed, Then it is refused", () => {
    expect(
      assistantConfigProposeOutputSchema.safeParse({
        applied: [],
        pending: { confirmationId: "k", loosening: [], expiresAt: 1 },
      }).success,
    ).toBe(false);
  });
});
