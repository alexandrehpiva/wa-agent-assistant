import { SETTINGS_REGISTRY, SettingOwner } from "../../../src/contracts/settings.js";
import type { SettingState, SettingsResponse } from "../api/types.js";
import { createFakeFetch, type FakeFetch, json, type RouteHandler } from "./fakes.js";
import { baseRoutes } from "./routes.js";

/** A settings answer built from the registry: every key at its default, the way a fresh installation reads. */
export function settingsResponse(overrides: Partial<SettingsResponse> = {}): SettingsResponse {
  const values = (owner: SettingOwner) =>
    Object.fromEntries(
      SETTINGS_REGISTRY.filter((entry) => entry.owner === owner).map((entry): [string, SettingState] => [
        entry.key,
        {
          value: entry.default,
          default: entry.default,
          min: entry.min,
          max: entry.max,
          offAllowed: entry.offAllowed,
          unit: entry.unit,
          applies: entry.applies,
          rule: entry.direction,
          section: entry.section,
        },
      ]),
    );
  return {
    assistant: { version: "rev-1", values: values(SettingOwner.Assistant) },
    panel: { version: 0, values: values(SettingOwner.Panel) },
    readOnly: [
      { id: "send_policy", value: "draft", details: { recipients: 2, dryRun: false } },
      { id: "gate", value: "dialog", details: { macDialog: false } },
      { id: "shell_access", value: false },
      { id: "accounts_queue", value: 2 },
      { id: "permission_mode", value: "auto" },
      { id: "tool_tiers", value: 3 },
      { id: "web_channel", value: true },
    ],
    ...overrides,
  };
}

/** The same answer with one key moved to another value. */
export function withValue(response: SettingsResponse, key: string, value: number | null): SettingsResponse {
  const owner = key.startsWith("panel.") ? "panel" : "assistant";
  const current = response[owner].values[key];
  if (!current) throw new Error(`no such key ${key}`);
  return {
    ...response,
    [owner]: { ...response[owner], values: { ...response[owner].values, [key]: { ...current, value } } },
  };
}

export function settingsRoutes(initial: SettingsResponse = settingsResponse()): Record<string, RouteHandler> {
  return {
    ...baseRoutes(),
    "GET /api/settings": () => json(initial),
    "GET /api/settings/history": () => json({ changes: [] }),
  };
}

export function settingsFetch(routes: Record<string, RouteHandler> = settingsRoutes()): FakeFetch {
  return createFakeFetch(routes);
}
