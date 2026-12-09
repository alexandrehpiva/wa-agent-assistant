/**
 * Chat `/lang` (alias `/idioma`): shows the language of the replies or changes it. The new language is saved in
 * `config.json`, applied to this process right away and used in the answer itself.
 */
import type { LanguageControl } from "../core/agent-ports.js";
import { getLocale, setLocale, t, tIn } from "../i18n/index.js";
import { LOCALE_LABELS, resolveLocale, SUPPORTED_LOCALES } from "../i18n/locales.js";

export async function runLangCommand(control: LanguageControl, args: string): Promise<string> {
  const wanted = args.trim();
  const list = SUPPORTED_LOCALES.join(", ");
  if (wanted === "") {
    const state = await control.current();
    const key = state.from === "env" ? "lang.chat.currentEnv" : "lang.chat.current";
    return t(key, { label: LOCALE_LABELS[state.locale] });
  }
  const locale = resolveLocale(wanted);
  if (locale === null) return t("lang.chat.unknown", { value: wanted, list });
  const state = await control.save(locale);
  setLocale(state.locale);
  if (state.locale !== locale) return t("lang.chat.envWins", { label: LOCALE_LABELS[getLocale()] });
  return tIn(locale, "lang.chat.switched");
}
