import { describe, expect, it } from "vitest";
import {
  assistantPersona,
  buildTurnPrompt,
  PERSONA_VERSION,
  personaVersionFor,
} from "../../src/agent/prompt.js";
import { withLocale } from "../../src/i18n/index.js";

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
