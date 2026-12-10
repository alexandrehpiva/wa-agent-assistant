import { describe, expect, it } from "vitest";
import { interpolate, placeholdersIn } from "../../src/i18n/format.js";
import {
  DEFAULT_LOCALE,
  getLocale,
  pickLocale,
  pluralTemplate,
  resolveLocale,
  setLocale,
  t,
  tIn,
  withLocale,
} from "../../src/i18n/index.js";

describe("resolveLocale", () => {
  it("given spellings of a supported language, when resolved, then they map to the canonical locale", () => {
    for (const input of ["pt-BR", "pt-br", "pt_BR", "pt", "Português", "portugues", " PT "]) {
      expect(resolveLocale(input), input).toBe("pt-BR");
    }
    for (const input of ["en-US", "en", "EN_us", "english", "Inglês"]) {
      expect(resolveLocale(input), input).toBe("en-US");
    }
  });

  it("given an unsupported or empty value, when resolved, then it is null", () => {
    for (const input of ["fr", "", "  ", undefined, null])
      expect(resolveLocale(input), String(input)).toBeNull();
  });
});

describe("interpolate and placeholdersIn", () => {
  it("given a template with placeholders, when interpolated, then names are replaced and unknown ones stay visible", () => {
    expect(interpolate("Hi {name}, {n} new", { name: "Ana", n: 3 })).toBe("Hi Ana, 3 new");
    expect(interpolate("Hi {name}", {})).toBe("Hi {name}");
    expect(interpolate("no params {x}", undefined)).toBe("no params {x}");
  });

  it("given JSON-like braces, when listed, then only identifiers count as placeholders", () => {
    expect(placeholdersIn('{"a": 1} {code} {code} {n}')).toEqual(["code", "n"]);
  });
});

describe("current locale", () => {
  it("given a scoped locale, when t runs inside, then it uses that locale and the process one is untouched", async () => {
    setLocale("en-US");
    expect(t("chat.commands.resumed")).toBe("Resumed.");
    const inside = await withLocale("pt-BR", async () => {
      await Promise.resolve();
      return { locale: getLocale(), text: t("chat.commands.resumed") };
    });
    expect(inside).toEqual({ locale: "pt-BR", text: "Retomado." });
    expect(getLocale()).toBe("en-US");
  });

  it("given setLocale, when t runs, then the process-wide language applies until it is changed back", () => {
    try {
      setLocale("pt-BR");
      expect(t("chat.commands.resumeFailed", { reason: "x" })).toBe("Não retomei: x");
    } finally {
      setLocale(DEFAULT_LOCALE);
    }
    expect(tIn("pt-BR", "chat.commands.resumed")).toBe("Retomado.");
  });
});

describe("pickLocale", () => {
  it("given env and config, when picked, then env wins, then config, then the default", () => {
    expect(pickLocale({ env: "pt", config: "en-US" })).toEqual({ locale: "pt-BR", from: "env", invalid: [] });
    expect(pickLocale({ config: "pt-BR" })).toEqual({ locale: "pt-BR", from: "config", invalid: [] });
    expect(pickLocale({})).toEqual({ locale: "en-US", from: "default", invalid: [] });
  });

  it("given an unsupported value, when picked, then it is skipped, reported, and the next source applies", () => {
    expect(pickLocale({ env: "klingon", config: "pt-BR" })).toEqual({
      locale: "pt-BR",
      from: "config",
      invalid: ["klingon"],
    });
    expect(pickLocale({ env: "  " })).toEqual({ locale: "en-US", from: "default", invalid: [] });
  });
});

describe("pluralTemplate", () => {
  const forms: Record<string, string> = { one: "{count} item", other: "{count} items" };
  const pick = (locale: "en-US" | "pt-BR", count: number) =>
    pluralTemplate(
      locale,
      count,
      (c) => forms[c],
      () => forms.other as string,
    );

  it("given counts, when picked, then English and Portuguese use one for 1 and other otherwise", () => {
    expect(pick("en-US", 1)).toBe("{count} item");
    expect(pick("en-US", 2)).toBe("{count} items");
    expect(pick("pt-BR", 1)).toBe("{count} item");
    expect(pick("pt-BR", 0)).toBe("{count} item");
  });

  it("given a category the catalog lacks, when picked, then other is used", () => {
    expect(
      pluralTemplate(
        "en-US",
        1,
        () => undefined,
        () => "fallback",
      ),
    ).toBe("fallback");
  });
});
