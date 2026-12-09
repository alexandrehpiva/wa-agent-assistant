/**
 * Internationalization of what the owner reads (WhatsApp replies, CLI output, dialogs, assistant persona and
 * prompts). In-house, no dependency: see docs/adr/0001-i18n-in-house.md.
 *
 *   t("agent.commands.resumed")                      -> text in the current locale
 *   t("agent.cancel.dropped", { count: 2 })           -> {placeholders} are checked at compile time
 *   tn("agent.cancel.dropped", 2, { count: 2 })       -> plural: picks `.one` / `.other` by the locale rules
 *
 * The current locale is process-wide (`setLocale`), overridable for one async scope (`withLocale`). Logs stay in
 * English and do not go through here.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { enUS } from "./catalog/en-US/index.js";
import { ptBR } from "./catalog/pt-BR/index.js";
import { interpolate } from "./format.js";
import { DEFAULT_LOCALE, type Locale, resolveLocale } from "./locales.js";
import type { ArgsOf, CatalogTree, FlatKey, PluralArgsOf, PluralBase, ValueAt } from "./types.js";

export {
  DEFAULT_LOCALE,
  isLocale,
  LOCALE_LABELS,
  type Locale,
  resolveLocale,
  SUPPORTED_LOCALES,
} from "./locales.js";
export type MessageKey = FlatKey<typeof enUS>;
type Catalog = typeof enUS;

const CATALOGS: Readonly<Record<Locale, CatalogTree>> = { "en-US": enUS, "pt-BR": ptBR };

let processLocale: Locale = DEFAULT_LOCALE;
const scope = new AsyncLocalStorage<Locale>();

export function getLocale(): Locale {
  return scope.getStore() ?? processLocale;
}

/** Sets the process-wide language (the daemon and the CLI call this once they know the configuration). */
export function setLocale(locale: Locale): void {
  processLocale = locale;
}

/** Runs `fn` (and everything it awaits) in `locale` without touching the process-wide setting. */
export function withLocale<T>(locale: Locale, fn: () => T): T {
  return scope.run(locale, fn);
}

/**
 * Language from the environment, then the configuration file, then the default. An unsupported value is ignored
 * (the next source applies); `invalid` names it so the caller can warn.
 */
export function pickLocale(sources: { env?: string | undefined; config?: string | undefined }): {
  locale: Locale;
  from: "env" | "config" | "default";
  invalid: string[];
} {
  const invalid: string[] = [];
  for (const [from, raw] of [
    ["env", sources.env],
    ["config", sources.config],
  ] as const) {
    if (raw === undefined || raw.trim() === "") continue;
    const locale = resolveLocale(raw);
    if (locale !== null) return { locale, from, invalid };
    invalid.push(raw);
  }
  return { locale: DEFAULT_LOCALE, from: "default", invalid };
}

function lookup(locale: Locale, key: string): string | undefined {
  let node: string | CatalogTree | undefined = CATALOGS[locale];
  for (const part of key.split(".")) {
    if (node === undefined || typeof node === "string") return undefined;
    node = node[part];
  }
  return typeof node === "string" ? node : undefined;
}

function resolve(locale: Locale, key: string): string {
  return lookup(locale, key) ?? lookup(DEFAULT_LOCALE, key) ?? key;
}

/** Message in an explicit locale (a reply to a chat that has its own language, a test). */
export function tIn<K extends MessageKey>(
  locale: Locale,
  key: K,
  ...args: ArgsOf<ValueAt<Catalog, K>>
): string {
  return interpolate(resolve(locale, key), args[0] as Record<string, string | number> | undefined);
}

/** Message in the current locale. */
export function t<K extends MessageKey>(key: K, ...args: ArgsOf<ValueAt<Catalog, K>>): string {
  return tIn(getLocale(), key, ...args);
}

type PluralKeys = PluralBase<MessageKey>;

/** Plural message: `base` names a node with `one` and `other` leaves; the locale's plural rules pick one. */
export function tn<B extends PluralKeys>(
  base: B,
  count: number,
  ...args: PluralArgsOf<ValueAt<Catalog, `${B}.other`>>
): string {
  const locale = getLocale();
  const template = pluralTemplate(
    locale,
    count,
    (category) => lookup(locale, `${base}.${category}`),
    () => resolve(locale, `${base}.other`),
  );
  return interpolate(template, {
    count,
    ...((args[0] as Record<string, string | number> | undefined) ?? {}),
  });
}

/** Every message key (used by the parity test and by tooling). */
export function allKeys(locale: Locale): string[] {
  const out: string[] = [];
  const walk = (node: CatalogTree, prefix: string): void => {
    for (const [name, child] of Object.entries(node)) {
      if (typeof child === "string") out.push(`${prefix}${name}`);
      else walk(child, `${prefix}${name}.`);
    }
  };
  walk(CATALOGS[locale], "");
  return out;
}

/** Raw template (no interpolation) for tooling and tests. */
export function rawTemplate(locale: Locale, key: string): string | undefined {
  return lookup(locale, key);
}

/** Template of the plural category of `count` in `locale`; `other` when the locale lacks that category. Pure. */
export function pluralTemplate(
  locale: Locale,
  count: number,
  find: (category: Intl.LDMLPluralRule) => string | undefined,
  other: () => string,
): string {
  return find(new Intl.PluralRules(locale).select(count)) ?? other();
}
