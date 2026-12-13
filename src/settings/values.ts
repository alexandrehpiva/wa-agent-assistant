/**
 * What the Settings area knows about the assistant's configuration: which registered keys exist, how to read a
 * key's value from a validated configuration, how to turn a change request into a stored value, the opaque version
 * of the approved configuration and the state each key is shown in. The registry (`@wa-agent/contracts`) describes
 * each key; nothing here decides whether a change loosens a limit (that stays with `config-diff`).
 */
import { createHash } from "node:crypto";
import {
  ASSISTANT_SETTING_KEYS,
  type SettingChangeValue,
  type SettingEntry,
  SettingOwner,
  type SettingState,
  settingConfigValue,
  settingEntry,
  settingStoredValue,
} from "@wa-agent/contracts";
import { type AssistantConfig, getConfigPath, parseAssistantConfig, setConfigPath } from "../policy/index.js";

/** A stored value: a number, or `null` for "off". */
export type StoredValue = number | null;

/** The registry entries of the keys the assistant owns, in registry order. */
export function assistantEntries(): SettingEntry[] {
  return ASSISTANT_SETTING_KEYS.flatMap((key) => {
    const entry = settingEntry(key);
    return entry !== undefined && entry.owner === SettingOwner.Assistant ? [entry] : [];
  });
}

/** The value of a registered key in a validated configuration (`null` when it is off; a switch reads 1 or 0). */
export function readStored(config: AssistantConfig, entry: SettingEntry): StoredValue {
  return settingStoredValue(entry, getConfigPath(config, "assistant", entry.key));
}

/**
 * The value a change request asks for: a number as given, `"off"` as `null`, and `null` ("back to the default") as the
 * registry default. The range check is `checkSettingValue`, done before this.
 */
export function resolveChange(entry: SettingEntry, raw: SettingChangeValue): StoredValue {
  if (raw === null) return entry.default;
  if (raw === "off") return null;
  return raw;
}

/**
 * Opaque revision of the approved configuration, as far as the Settings area is concerned: a hash of the values of
 * the registered keys. Changing any of them (from here, by editing the file and reloading, or by another request)
 * changes it, so a stale `expectedVersion` is caught.
 */
export function versionOf(config: AssistantConfig): string {
  const pairs = assistantEntries().map((entry) => [entry.key, readStored(config, entry)] as const);
  return createHash("sha256").update(JSON.stringify(pairs)).digest("hex").slice(0, 32);
}

/** How each registered key is shown: the current value and everything that describes it. */
export function stateOf(config: AssistantConfig): Record<string, SettingState> {
  const values: Record<string, SettingState> = {};
  for (const entry of assistantEntries()) {
    values[entry.key] = {
      value: readStored(config, entry),
      default: entry.default,
      min: entry.min,
      max: entry.max,
      offAllowed: entry.offAllowed,
      unit: entry.unit,
      applies: entry.applies,
      rule: entry.direction,
      section: entry.section,
    };
  }
  return values;
}

/**
 * A copy of the configuration with the values set and the whole thing validated again by the strict schema of the
 * assistant (the schema keeps the last word: a value inside the registry range that the schema refuses is refused).
 * Throws `WaError("INVALID_INPUT")` from the schema.
 */
export function withValues(
  config: AssistantConfig,
  values: Readonly<Record<string, StoredValue>>,
): AssistantConfig {
  const draft = structuredClone(config);
  for (const [key, value] of Object.entries(values)) {
    const entry = settingEntry(key);
    // A switch is a number on the routes and a boolean in the file; the schema below has the last word.
    setConfigPath(draft, "assistant", key, entry === undefined ? value : settingConfigValue(entry, value));
  }
  return parseAssistantConfig(draft);
}
