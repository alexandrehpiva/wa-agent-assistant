import { afterEach, describe, expect, it } from "vitest";
import { runLangCommand } from "../../../src/agent/lang-command.js";
import type { LanguageControl, LanguageState } from "../../../src/core/agent-ports.js";
import { getLocale, setLocale } from "../../../src/i18n/index.js";

afterEach(() => setLocale("en-US"));

/** Control that remembers the saved value; `env` simulates WA_AGENT_LANG winning over the file. */
function control(start: LanguageState, env?: LanguageState["locale"]) {
  const saves: string[] = [];
  let file = start.locale;
  const state = (): LanguageState =>
    env ? { locale: env, from: "env" } : { locale: file, from: start.from };
  const ctl: LanguageControl = {
    current: async () => state(),
    save: async (locale) => {
      saves.push(locale);
      file = locale;
      return state();
    },
  };
  return { ctl, saves };
}

describe("chat /lang action", () => {
  it("Given English, When /lang has no argument, Then it names the language and how to change it", async () => {
    const { ctl } = control({ locale: "en-US", from: "default" });

    const reply = await runLangCommand(ctl, "");

    expect(reply).toBe("I reply in English (en-US). Change it with /lang pt-BR or /lang en-US.");
  });

  it("Given English, When /lang pt-BR, Then it saves, switches the process and answers in Portuguese", async () => {
    const { ctl, saves } = control({ locale: "en-US", from: "default" });

    const reply = await runLangCommand(ctl, "pt-BR");

    expect(saves).toEqual(["pt-BR"]);
    expect(getLocale()).toBe("pt-BR");
    expect(reply).toBe("A partir de agora respondo em português.");
  });

  it("Given Portuguese, When /lang en, Then it switches back and answers in English", async () => {
    setLocale("pt-BR");
    const { ctl, saves } = control({ locale: "pt-BR", from: "config" });

    const reply = await runLangCommand(ctl, " en ");

    expect(saves).toEqual(["en-US"]);
    expect(getLocale()).toBe("en-US");
    expect(reply).toBe("From now on I reply in English.");
  });

  it("Given Portuguese, When /lang with no argument, Then the answer is in Portuguese", async () => {
    setLocale("pt-BR");
    const { ctl } = control({ locale: "pt-BR", from: "config" });

    expect(await runLangCommand(ctl, "")).toBe(
      "Respondo em Português (pt-BR). Mude com /lang pt-BR ou /lang en-US.",
    );
  });

  it("Given an unknown value, When /lang klingon, Then nothing is saved and the answer lists the valid ones in the current language", async () => {
    const { ctl, saves } = control({ locale: "en-US", from: "default" });

    const reply = await runLangCommand(ctl, "klingon");

    expect(saves).toEqual([]);
    expect(getLocale()).toBe("en-US");
    expect(reply).toBe('I do not know the language "klingon". Use one of: en-US, pt-BR.');
  });

  it("Given WA_AGENT_LANG forces English, When /lang pt-BR, Then it is saved but the reply says the variable wins and the language stays", async () => {
    const { ctl, saves } = control({ locale: "en-US", from: "env" }, "en-US");

    const reply = await runLangCommand(ctl, "pt-BR");

    expect(saves).toEqual(["pt-BR"]);
    expect(getLocale()).toBe("en-US");
    expect(reply).toContain("WA_AGENT_LANG environment variable on the Mac wins");
  });

  it("Given WA_AGENT_LANG is set, When /lang with no argument, Then it says the variable sets the language", async () => {
    const { ctl } = control({ locale: "en-US", from: "env" }, "en-US");

    expect(await runLangCommand(ctl, "")).toContain("WA_AGENT_LANG");
  });
});
