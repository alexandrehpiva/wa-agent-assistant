/**
 * What the Settings screen knows about a setting and about what the owner typed, without any React. The registry of the
 * contract says what a setting is; this file turns it, the server's values and the drafts into what the screen shows
 * and what it sends. Whether a change really needs the authenticator code is the assistant's decision: `asksCode` here
 * is only a hint shown before saving, from the direction rule the registry carries.
 */

import {
  checkSettingValue,
  SETTING_OFF,
  SETTING_SECTIONS,
  SETTINGS_REGISTRY,
  SettingDirection,
  type SettingEntry,
  SettingOwner,
} from "../../../../src/contracts/settings.js";
import type {
  SettingChangeValue,
  SettingState,
  SettingsPanelPatchBody,
  SettingsResponse,
} from "../../api/types.js";
import { t } from "../../i18n/pt-BR.js";

export const READ_ONLY_SECTION = "read-only";
export const HISTORY_SECTION = "history";
export type ScreenSection =
  | (typeof SETTING_SECTIONS)[number]
  | typeof READ_ONLY_SECTION
  | typeof HISTORY_SECTION;

/** What the owner chose for one setting, not yet saved. `text` is what is in the field. */
export type Draft = { kind: "value"; text: string } | { kind: "off" } | { kind: "default" };
export type Drafts = Readonly<Record<string, Draft>>;

/** A setting with its description from the registry and its current state from the server. */
export interface SettingView {
  entry: SettingEntry;
  state: SettingState;
}

function stateIn(response: SettingsResponse, entry: SettingEntry): SettingState | undefined {
  const owner = entry.owner === SettingOwner.Assistant ? response.assistant : response.panel;
  return owner.values[entry.key];
}

/** The settings of a section, in registry order; a key the server did not send is left out. */
export function settingsOf(section: ScreenSection, response: SettingsResponse): SettingView[] {
  const views: SettingView[] = [];
  for (const entry of SETTINGS_REGISTRY) {
    if (entry.section !== section) continue;
    const state = stateIn(response, entry);
    if (state !== undefined) views.push({ entry, state });
  }
  return views;
}

/** The sections to list: those with at least one setting today, then the two that always exist. */
export function visibleSections(response: SettingsResponse): ScreenSection[] {
  const withSettings = SETTING_SECTIONS.filter((section) => settingsOf(section, response).length > 0);
  return [...withSettings, READ_ONLY_SECTION, HISTORY_SECTION];
}

/** Every setting the screen shows, in registry order. */
export function allViews(response: SettingsResponse): SettingView[] {
  return SETTING_SECTIONS.flatMap((section) => settingsOf(section, response));
}

/** The value a draft stands for: a number, `null` for off, `undefined` when the field cannot be read. */
export function resolve(view: SettingView, draft: Draft): number | null | undefined {
  if (draft.kind === "off") return null;
  if (draft.kind === "default") return view.state.default;
  const text = draft.text.trim().replace(",", ".");
  if (text === "") return undefined;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export type Problem = "not-a-number" | "out-of-range" | "off-not-allowed";

/** Why a draft cannot be saved, or `null` when it can. */
export function problemOf(view: SettingView, draft: Draft): Problem | null {
  if (draft.kind === "default") return null;
  if (draft.kind === "off")
    return checkSettingValue(view.entry, SETTING_OFF) === "ok" ? null : "off-not-allowed";
  const value = resolve(view, draft);
  if (value === undefined || value === null) return "not-a-number";
  return checkSettingValue(view.entry, value) === "ok" ? null : "out-of-range";
}

/** True when the draft is valid and would move the setting to another value. */
export function isChanged(view: SettingView, draft: Draft | undefined): boolean {
  if (draft === undefined || problemOf(view, draft) !== null) return false;
  return resolve(view, draft) !== view.state.value;
}

/** What to send for a draft: a number, `"off"`, or `null` to go back to the default. */
export function changeOf(draft: Draft): SettingChangeValue {
  if (draft.kind === "default") return null;
  if (draft.kind === "off") return SETTING_OFF;
  return Number(draft.text.trim().replace(",", "."));
}

/** Hint: would this draft be a loosening by the setting's direction rule? The assistant decides for real. */
export function asksCode(view: SettingView, draft: Draft | undefined): boolean {
  if (!isChanged(view, draft) || draft === undefined) return false;
  const next = resolve(view, draft);
  const current = view.state.value;
  if (next === undefined) return false;
  if (view.state.rule === SettingDirection.Neutral) return false;
  if (view.state.rule === SettingDirection.OffOrRaiseAsksCode && next === null) return current !== null;
  if (next === null || current === null) return false;
  return next > current;
}

/** Which of the two kinds of reminder a setting shows: when changing it asks for the code, or that it is free. */
export function ruleHint(view: SettingView): string {
  switch (view.state.rule) {
    case SettingDirection.RaisingAsksCode:
      return t.settings.asksCodeRaise;
    case SettingDirection.OffOrRaiseAsksCode:
      return t.settings.asksCodeOff;
    default:
      return t.settings.freeToChange;
  }
}

export interface SaveRequests {
  assistant: { expectedVersion: string; changes: Record<string, SettingChangeValue> } | null;
  panel: SettingsPanelPatchBody | null;
  /** How many settings will be sent. */
  count: number;
}

/** The requests that save the drafts that change something; invalid or unchanged drafts are left out. */
export function requestsFor(response: SettingsResponse, drafts: Drafts): SaveRequests {
  const assistant: Record<string, SettingChangeValue> = {};
  const panel: Record<string, SettingChangeValue> = {};
  for (const view of allViews(response)) {
    const draft = drafts[view.entry.key];
    if (draft === undefined || !isChanged(view, draft)) continue;
    (view.entry.owner === SettingOwner.Assistant ? assistant : panel)[view.entry.key] = changeOf(draft);
  }
  const assistantCount = Object.keys(assistant).length;
  const panelCount = Object.keys(panel).length;
  return {
    assistant:
      assistantCount === 0 ? null : { expectedVersion: response.assistant.version, changes: assistant },
    panel: panelCount === 0 ? null : { expectedVersion: response.panel.version, changes: panel },
    count: assistantCount + panelCount,
  };
}

/** True when some draft cannot be saved as written. */
export function hasProblem(response: SettingsResponse, drafts: Drafts): boolean {
  return allViews(response).some((view) => {
    const draft = drafts[view.entry.key];
    return draft !== undefined && problemOf(view, draft) !== null;
  });
}

/** A switch is 1 (on) or 0 (off) on the wire; people read it as on or off. */
function flagText(value: number): string {
  return value === 1 ? t.settings.flag.on : t.settings.flag.off;
}

const numberFormat = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 2 });

/** A number with the unit of the setting, as people say it ("20 por hora", "US$ 5"); `null` is off. */
export function formatValue(entry: SettingEntry, value: number | null): string {
  if (value === null) return t.settings.off;
  if (entry.unit === "flag") return flagText(value);
  const unit = t.settings.unitTexts[entry.unit];
  return `${unit.prefix}${numberFormat.format(value)}${unit.suffix}`;
}

/** A value for a sentence that already names the setting: the unit only where a bare number would confuse (money, percent). */
export function formatBare(entry: SettingEntry, value: number | null): string {
  if (value === null) return t.settings.off;
  if (entry.unit === "flag") return flagText(value);
  const unit = t.settings.unitTexts[entry.unit];
  const keepUnit = entry.unit === "usd" || entry.unit === "percent";
  return keepUnit ? `${unit.prefix}${numberFormat.format(value)}${unit.suffix}` : numberFormat.format(value);
}

/** "1 a 120 por hora": the unit once, at the end. */
export function formatRange(entry: SettingEntry, state: SettingState): string {
  if (entry.unit === "flag") return t.settings.flag.range;
  const unit = t.settings.unitTexts[entry.unit];
  const min = numberFormat.format(state.min);
  const max = numberFormat.format(state.max);
  return `${unit.prefix}${t.settings.rangeTo(min, max)}${unit.suffix}`;
}

export function labelOf(key: string): string {
  return t.settings.keys[key]?.label ?? key;
}
