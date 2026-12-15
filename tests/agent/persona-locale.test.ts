import { describe, expect, it } from "vitest";
import {
  assistantPersona,
  buildTurnPrompt,
  PERSONA_VERSION,
  personaVersionFor,
} from "../../src/agent/prompt.js";
import { t, withLocale } from "../../src/i18n/index.js";

const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);

describe("persona in the owner's language", () => {
  it("given en-US, when the persona is read, then it is the English persona and the turn prompt is in English", () => {
    const persona = withLocale("en-US", () => assistantPersona());
    const prompt = withLocale("en-US", () =>
      buildTurnPrompt({ requests: [{ text: "hi", origin: "text", at: NOW }], now: NOW }),
    );
    expect(persona.startsWith("You are the owner's personal assistant.")).toBe(true);
    expect(prompt).toContain("Current time:");
  });

  it("given pt-BR, when the persona is read, then it is in Portuguese and differs from English", () => {
    const en = withLocale("en-US", () => assistantPersona());
    const pt = withLocale("pt-BR", () => assistantPersona());
    expect(pt).not.toBe(en);
    expect(pt.startsWith("Você é o assistente pessoal do dono.")).toBe(true);
    expect(pt).toContain("wa_sessions_inbox_send");
  });

  it("given the two languages, when the persona version is read, then en-US keeps the constant and pt-BR rotates it", () => {
    expect(personaVersionFor("en-US")).toBe(PERSONA_VERSION);
    expect(personaVersionFor("pt-BR")).not.toBe(PERSONA_VERSION);
    expect(personaVersionFor("pt-BR")).not.toBe(personaVersionFor("en-US"));
  });
});

describe("persona: which session gets a request", () => {
  const ROUTING_KEY = "personas.agentPrompt.persona.sessionRouting" as const;
  const SETTINGS_KEY = "personas.agentPrompt.persona.settingsChanges" as const;

  it.each(["en-US", "pt-BR"] as const)(
    "given %s, when the persona is read, then the routing rule is in it after the settings rule, with the same tools named",
    (locale) => {
      const persona = withLocale(locale, () => assistantPersona());
      const routing = withLocale(locale, () => t(ROUTING_KEY));
      const settings = withLocale(locale, () => t(SETTINGS_KEY));

      expect(persona).toContain(routing);
      expect(persona.indexOf(routing)).toBeGreaterThan(persona.indexOf(settings));
      expect(routing).toContain("wa policy allow");
      expect(routing).toContain("maintenance_session");
      expect(routing).toContain("cca");
    },
  );

  it("given the persona version, when read, then it was bumped so open sessions pick the rule up", () => {
    expect(PERSONA_VERSION).toBeGreaterThanOrEqual(35);
  });
});

describe("persona: writing to someone else in the owner's name", () => {
  it.each(["en-US", "pt-BR"] as const)(
    "given %s, when the persona is read, then it tells the assistant to read the recent messages first and to avoid an AI tone",
    (locale) => {
      const persona = withLocale(locale, () => assistantPersona());
      const rule = withLocale(locale, () => t("personas.agentPrompt.persona.writeForOwner"));
      expect(persona).toContain(rule);
      expect(rule).toContain("wa_list_messages");
    },
  );
});
