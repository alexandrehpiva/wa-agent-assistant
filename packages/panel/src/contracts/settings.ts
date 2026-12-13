/** Settings of the panel and the assistant: the registry and the route shapes live in `@wa-agent/contracts`. */

/** What `GET /api/settings/panel` answers: the panel's values the screen applies at once. */
export type PanelSettingsView = SettingsPanelGetResponse;

import type { SettingsPanelGetResponse } from "@wa-agent/contracts";

export type {
  AccountUsageEntry,
  AssistantConfigConfirmOutput,
  AssistantConfigProposeInput,
  AssistantConfigProposeOutput,
  Loosening,
  PendingConfirmation,
  ReadOnlySetting,
  SettingChangeRecord,
  SettingChangeValue,
  SettingEntry,
  SettingState,
  SettingsPanelPatchBody,
  SettingsResponse,
} from "@wa-agent/contracts";
export {
  CONFIRMATION_TTL_MINUTES,
  checkSettingValue,
  PANEL_SETTING_KEYS,
  READ_ONLY_SETTING_IDS,
  ReadOnlySettingId,
  SETTING_OFF,
  SETTING_SECTIONS,
  SETTINGS_REGISTRY,
  SETTINGS_ROUTES,
  SettingApplies,
  SettingDirection,
  SettingOwner,
  SettingSection,
  SettingUnit,
  settingEntry,
  settingsAssistantPatchBodySchema,
  settingsCancelBodySchema,
  settingsConfirmBodySchema,
  settingsHistoryQuerySchema,
  settingsPanelPatchBodySchema,
  settingsResponseSchema,
} from "@wa-agent/contracts";
