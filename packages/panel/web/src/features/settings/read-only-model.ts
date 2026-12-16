/**
 * What the read only section prints. The assistant sends ids, modes, counts and named details; the screen has a closed
 * vocabulary for them in the text catalog. A key or a value outside that vocabulary is left out, never printed as it
 * came: the owner sees the name of the item and, for a flag, Ativo or Desligado, or nothing.
 */
import { ReadOnlySettingId } from "@wa-agent/contracts";
import type { ReadOnlySetting } from "../../api/types.js";
import { t } from "../../i18n/pt-BR.js";

type Scalar = string | number | boolean | null;
const words = t.settings.readOnly;

export interface ReadOnlyDetailView {
  key: string;
  label: string;
  value: string;
}

export interface ReadOnlyItemView {
  id: ReadOnlySettingId;
  label: string;
  /** Null when the value is unknown or has no words: the item then shows only its label. */
  value: string | null;
  details: ReadOnlyDetailView[];
}

const flagText = (value: Scalar): string | null =>
  typeof value === "boolean" ? (value ? words.on : words.off) : null;

const enumText = (table: Readonly<Record<string, string>> | undefined, value: Scalar): string | null =>
  typeof value === "string" && table !== undefined && Object.hasOwn(table, value)
    ? (table[value] ?? null)
    : null;

const countText = (format: ((n: number) => string) | undefined, value: Scalar): string | null =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && format ? format(value) : null;

type Lookup<T> = Readonly<Partial<Record<string, T>>>;
const VALUES: Lookup<Readonly<Record<string, string>>> = words.values;
const COUNTS: Lookup<(n: number) => string> = words.counts;
const DETAIL_VALUES: Lookup<Readonly<Record<string, string>>> = words.detailValues;
const DETAIL_COUNTS: Lookup<(n: number) => string> = words.detailCounts;
const DETAIL_LABELS: Lookup<string> = words.detailLabels;

/** Items that carry details, and the only keys the screen prints for each of them. */
const DETAIL_KEYS: Lookup<readonly string[]> = {
  [ReadOnlySettingId.SendPolicy]: [
    "dryRun",
    "recipients",
    "groupsAllowed",
    "groupSendConfirmation",
    "groupsWithoutConfirmation",
  ],
  [ReadOnlySettingId.Gate]: ["macDialog"],
};

function valueText(id: string, value: Scalar): string | null {
  return flagText(value) ?? enumText(VALUES[id], value) ?? countText(COUNTS[id], value);
}

function detailText(key: string, value: Scalar): string | null {
  return flagText(value) ?? enumText(DETAIL_VALUES[key], value) ?? countText(DETAIL_COUNTS[key], value);
}

/** The view of an item, or null for an id the screen has no name for (an assistant newer than this screen). */
export function readOnlyItemView(item: ReadOnlySetting): ReadOnlyItemView | null {
  if (!Object.hasOwn(words.labels, item.id)) return null;
  const allowed = DETAIL_KEYS[item.id] ?? [];
  const details: ReadOnlyDetailView[] = [];
  for (const key of allowed) {
    const label = DETAIL_LABELS[key];
    const raw = item.details && Object.hasOwn(item.details, key) ? item.details[key] : undefined;
    const value = raw === undefined ? null : detailText(key, raw);
    if (label !== undefined && value !== null) details.push({ key, label, value });
  }
  return { id: item.id, label: words.labels[item.id], value: valueText(item.id, item.value), details };
}
