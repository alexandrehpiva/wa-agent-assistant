import { describe, expect, it } from "vitest";
import { placeholdersIn } from "../../src/i18n/format.js";
import { allKeys, DEFAULT_LOCALE, rawTemplate, SUPPORTED_LOCALES } from "../../src/i18n/index.js";

/** Characters that must never reach a text the owner reads (invisible or look-alike spaces and marks). */
const HIDDEN = /[​-‏‪- ⁠-⁤﻿￼  - ]|[\u{E0000}-\u{E007F}]/u;

/**
 * Messages that are legitimately identical in English and Portuguese (names, commands, formats). Anything else
 * with three or more words that is equal in both languages was probably never translated.
 */
const SAME_IN_ALL_LOCALES: ReadonlySet<string> = new Set<string>([
  // Pure layouts made only of placeholders and punctuation: nothing to translate.
  "watch.text.staleItem",
  "watch.text.teamsLine",
]);

const others = SUPPORTED_LOCALES.filter((locale) => locale !== DEFAULT_LOCALE);
const baseKeys = allKeys(DEFAULT_LOCALE);

describe("message catalog", () => {
  it("given the default locale, when read, then it has messages and no empty or hidden-character text", () => {
    expect(baseKeys.length).toBeGreaterThan(0);
    for (const key of baseKeys) {
      const text = rawTemplate(DEFAULT_LOCALE, key) as string;
      expect(text.trim(), key).not.toBe("");
      expect(HIDDEN.test(text), `${key} has a hidden character`).toBe(false);
    }
  });

  it("given every locale, when keys are compared with the default, then none is missing or extra", () => {
    for (const locale of others) {
      expect(allKeys(locale).sort(), locale).toEqual([...baseKeys].sort());
    }
  });

  it("given every key, when {placeholders} are compared with the default, then each locale uses exactly the same ones", () => {
    for (const locale of others) {
      for (const key of baseKeys) {
        const base = placeholdersIn(rawTemplate(DEFAULT_LOCALE, key) as string).sort();
        const other = placeholdersIn(rawTemplate(locale, key) as string).sort();
        expect(other, `${locale} ${key}`).toEqual(base);
      }
    }
  });

  it("given every locale, when texts are read, then none is empty or carries a hidden character", () => {
    for (const locale of others) {
      for (const key of baseKeys) {
        const text = rawTemplate(locale, key) as string;
        expect(text.trim(), `${locale} ${key}`).not.toBe("");
        expect(HIDDEN.test(text), `${locale} ${key} has a hidden character`).toBe(false);
      }
    }
  });

  it("given a plural group, when keys are listed, then every locale has the one and other forms together", () => {
    for (const locale of SUPPORTED_LOCALES) {
      const keys = new Set(allKeys(locale));
      for (const key of keys) {
        if (key.endsWith(".other"))
          expect(keys.has(key.replace(/\.other$/, ".one")), `${locale} ${key}`).toBe(true);
        if (key.endsWith(".one"))
          expect(keys.has(key.replace(/\.one$/, ".other")), `${locale} ${key}`).toBe(true);
      }
    }
  });

  it("given a Portuguese message of three or more words, when compared with English, then it is not left untranslated", () => {
    const untranslated: string[] = [];
    for (const locale of others) {
      for (const key of baseKeys) {
        const text = rawTemplate(DEFAULT_LOCALE, key) as string;
        if (text.trim().split(/\s+/).length < 3) continue;
        if (rawTemplate(locale, key) === text && !SAME_IN_ALL_LOCALES.has(key))
          untranslated.push(`${locale} ${key}`);
      }
    }
    expect(untranslated).toEqual([]);
  });
});
