/**
 * Locales the product can speak. The first entry is the repository default. Adding a language means adding it
 * here, a catalog folder under `catalog/` and an entry in `vocabulary.ts`; the compiler lists what is missing.
 */
export const SUPPORTED_LOCALES = ["en-US", "pt-BR"] as const;

export type Locale = (typeof SUPPORTED_LOCALES)[number];

/** Language of a fresh install and of the public repository. */
export const DEFAULT_LOCALE: Locale = "en-US";

/** How each locale names itself (shown by `wa lang` and by the chat command). */
export const LOCALE_LABELS: Readonly<Record<Locale, string>> = {
  "en-US": "English (en-US)",
  "pt-BR": "Português (pt-BR)",
};

const ALIASES: Readonly<Record<string, Locale>> = {
  en: "en-US",
  "en-us": "en-US",
  english: "en-US",
  ingles: "en-US",
  inglês: "en-US",
  pt: "pt-BR",
  "pt-br": "pt-BR",
  portuguese: "pt-BR",
  portugues: "pt-BR",
  português: "pt-BR",
};

/** The locale a user-typed value stands for (`pt`, `pt_BR`, `English`...), or `null` when it is not supported. */
export function resolveLocale(input: string | null | undefined): Locale | null {
  if (input === null || input === undefined) return null;
  const key = input.trim().toLowerCase().replace(/_/g, "-");
  if (key === "") return null;
  const exact = SUPPORTED_LOCALES.find((locale) => locale.toLowerCase() === key);
  return exact ?? ALIASES[key] ?? null;
}

export function isLocale(value: unknown): value is Locale {
  return typeof value === "string" && (SUPPORTED_LOCALES as readonly string[]).includes(value);
}
