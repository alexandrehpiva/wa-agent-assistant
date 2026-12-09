import { describe, expect, it } from "vitest";
import { withLocale } from "../../src/i18n/index.js";
import { SUPPORTED_LOCALES } from "../../src/i18n/locales.js";
import { commandIdOf, VOCABULARY, wordsOf } from "../../src/i18n/vocabulary.js";
import { describeWindow, parseScheduleText, parseWindow } from "../../src/watch/window.js";

describe("vocabulary", () => {
  it("given every supported locale, when listed, then each one has an entry", () => {
    expect(Object.keys(VOCABULARY).sort()).toEqual([...SUPPORTED_LOCALES].sort());
  });

  it("given the approve and refuse words of all locales, when merged, then no word does both", () => {
    const approve = new Set(wordsOf((v) => v.approveWords));
    for (const word of wordsOf((v) => v.refuseWords)) expect(approve.has(word), word).toBe(false);
  });

  it("given typed command words, when resolved, then every language reaches the canonical command", () => {
    expect(commandIdOf("usage")).toBe("usage");
    expect(commandIdOf("USO")).toBe("usage");
    expect(commandIdOf("ajuda")).toBe("help");
    expect(commandIdOf("idioma")).toBe("lang");
    expect(commandIdOf("language")).toBe("lang");
    expect(commandIdOf("sim")).toBe("yes");
    expect(commandIdOf("nao")).toBe("no");
    expect(commandIdOf("pausar")).toBe("pause");
    expect(commandIdOf("tempestade")).toBeNull();
  });
});

describe("active hours and schedules in both languages", () => {
  it("given the old Portuguese spellings, when parsed, then they equal the English ones", () => {
    expect(parseWindow("seg-sex 08:00-20:00")).toEqual(parseWindow("mon-fri 08:00-20:00"));
    expect(parseWindow("sáb,dom 9-12")).toEqual(parseWindow("sat,sun 09:00-12:00"));
    expect(parseWindow("todos 08:00-20:00")).toEqual(parseWindow("all 08:00-20:00"));
    expect(parseWindow("úteis 08:00-20:00")).toEqual(parseWindow("weekdays 08:00-20:00"));
    expect(parseWindow("sempre")).toBeNull();
    expect(parseWindow("always")).toBeNull();
    expect(parseScheduleText("seg-sex 18:00")).toBe("0 18 * * 1-5");
    expect(parseScheduleText("uteis 18h")).toBe("0 18 * * 1-5");
    expect(parseScheduleText("sex 17:30")).toBe("30 17 * * 5");
  });

  it("given a window, when described, then the text follows the configured language", () => {
    const window = parseWindow("mon-fri 08:00-20:00");
    expect(describeWindow(window)).toBe("Mon to Fri, 08:00 to 20:00");
    expect(withLocale("pt-BR", () => describeWindow(window))).toBe("seg a sex, 08:00 às 20:00");
    expect(withLocale("pt-BR", () => describeWindow(null))).toBe("a qualquer hora");
  });
});
