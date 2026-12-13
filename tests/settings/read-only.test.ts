/**
 * The read-only section of the Settings screen carries product states and counts in a closed vocabulary, never an
 * internal name or a raw value of the configuration. The test walks every combination of the inputs that feed it and
 * checks each item against the documented vocabulary (docs/CONFIGURATION.md, "Read-only items").
 */
import { READ_ONLY_SETTING_IDS, readOnlySettingSchema } from "@wa-agent/contracts";
import { describe, expect, it } from "vitest";
import type { PolicyConfig } from "../../src/core/types.js";
import { defaultAssistantConfig, defaultPolicyConfig } from "../../src/policy/index.js";
import { READ_ONLY_VOCABULARY, readOnlyItems } from "../../src/settings/read-only.js";

/** Names and raw values the configuration uses inside; none may reach the screen. */
const INTERNAL_WORDS = [
  "dryRun",
  "recipients_allowed",
  "groupsAllowed",
  "groupsWithoutConfirmation",
  "groupSendConfirmation",
  "macDialog",
  "readonly",
  "interact",
  "draft",
  "send",
  "dialog",
  "always",
  "auto",
  "default",
  "true",
  "false",
];

function combinations() {
  const out: { policy: PolicyConfig; assistant: ReturnType<typeof defaultAssistantConfig> }[] = [];
  for (const mode of ["readonly", "interact", "draft", "send"] as const)
    for (const dryRun of [true, false])
      for (const allowGroups of [true, false])
        for (const groupSendConfirmation of ["always", "off"] as const)
          for (const humanGate of ["dialog", "off"] as const)
            for (const humanGateMacDialog of [true, false])
              for (const allowBash of [true, false])
                for (const permissionMode of ["auto", "default"] as const) {
                  const policy = {
                    ...defaultPolicyConfig("/state", "darwin"),
                    mode,
                    dryRun,
                    allowGroups,
                    groupSendConfirmation,
                    humanGate,
                    humanGateMacDialog,
                    allowedRecipients: ["recipient-a", "recipient-b"],
                  } satisfies PolicyConfig;
                  const assistant = structuredClone(defaultAssistantConfig());
                  assistant.runner.allowBash = allowBash;
                  assistant.runner.permissionMode = permissionMode;
                  out.push({ policy, assistant });
                }
  return out;
}

const isCount = (value: unknown): boolean =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

describe("the read-only items: a closed vocabulary", () => {
  it("Given the contract's ids, When listing the vocabulary, Then it has exactly those ids", () => {
    expect(Object.keys(READ_ONLY_VOCABULARY).sort()).toEqual([...READ_ONLY_SETTING_IDS].sort());
  });

  it("Given the vocabulary, When pinned, Then the keys and the values are the documented ones", () => {
    const flat = Object.fromEntries(
      Object.entries(READ_ONLY_VOCABULARY).map(([id, spec]) => [
        id,
        {
          value: spec.value,
          details: Object.fromEntries(Object.entries(spec.details).map(([key, allowed]) => [key, allowed])),
        },
      ]),
    );

    expect(flat).toEqual({
      send_policy: {
        value: ["read_only", "with_confirmation", "free"],
        details: {
          simulation: ["on", "off"],
          recipients: "count",
          groups: ["blocked", "with_confirmation", "free"],
          groups_without_confirmation: "count",
        },
      },
      gate: { value: ["on", "off"], details: { mac_confirmation: ["on", "off"] } },
      shell_access: { value: ["on", "off"], details: {} },
      accounts_queue: { value: "count", details: {} },
      permission_mode: { value: ["automatic", "manual"], details: {} },
      tool_tiers: { value: "count", details: {} },
      web_channel: { value: ["on", "off"], details: {} },
    });
  });

  it("Given every combination of the inputs, When the items are built, Then each one fits the vocabulary and the contract schema", () => {
    const all = combinations();
    expect(all.length).toBe(4 * 2 * 2 * 2 * 2 * 2 * 2 * 2);
    for (const { policy, assistant } of all) {
      const items = readOnlyItems(policy, assistant);

      expect(items.map((item) => item.id)).toEqual([...READ_ONLY_SETTING_IDS]);
      for (const item of items) {
        const spec = READ_ONLY_VOCABULARY[item.id];
        expect(readOnlySettingSchema.safeParse(item).success).toBe(true);
        if (spec.value === "count") expect(isCount(item.value), item.id).toBe(true);
        else expect(spec.value, `${item.id}=${String(item.value)}`).toContain(item.value);
        for (const [key, value] of Object.entries(item.details ?? {})) {
          const allowed = spec.details[key as keyof typeof spec.details];
          expect(allowed, `${item.id}.${key}`).toBeDefined();
          if (allowed === "count") expect(isCount(value), `${item.id}.${key}`).toBe(true);
          else expect(allowed, `${item.id}.${key}=${String(value)}`).toContain(value);
        }
      }
    }
  });

  it("Given every combination, When the items are serialized, Then no key or value is an internal name or a raw value of the configuration", () => {
    for (const { policy, assistant } of combinations()) {
      const text = JSON.stringify(readOnlyItems(policy, assistant));
      const tokens = [...text.matchAll(/"([^"]+)"/g)].map((match) => match[1]);

      for (const word of INTERNAL_WORDS) expect(tokens, word).not.toContain(word);
      expect(text).not.toContain("recipient-a");
    }
  });

  it("Given a policy that sends freely with simulation on, When built, Then the state and the simulation are separate facts", () => {
    const policy = { ...defaultPolicyConfig("/state", "darwin"), mode: "send", dryRun: true } as PolicyConfig;

    const send = readOnlyItems(policy, defaultAssistantConfig())[0];

    expect(send).toMatchObject({ id: "send_policy", value: "free", details: { simulation: "on" } });
  });

  it("Given the default configuration, When built, Then reading only, no groups, gate on, no shell, automatic permissions", () => {
    const items = Object.fromEntries(
      readOnlyItems(defaultPolicyConfig("/state", "darwin"), defaultAssistantConfig()).map((item) => [
        item.id,
        item,
      ]),
    );

    expect(items.send_policy).toEqual({
      id: "send_policy",
      value: "read_only",
      details: { simulation: "off", recipients: 0, groups: "blocked", groups_without_confirmation: 0 },
    });
    expect(items.gate).toEqual({ id: "gate", value: "on", details: { mac_confirmation: "off" } });
    expect(items.shell_access?.value).toBe("off");
    expect(items.permission_mode?.value).toBe("automatic");
    expect(items.web_channel?.value).toBe("off");
  });
});
