import { describe, expect, it } from "vitest";
import {
  CODE_TEXT_SITUATIONS,
  type CodeTextContext,
  PlaceholderCodeTexts,
  situationFor,
} from "../../src/secrets/code-texts.js";

const BANNED = /totp|token|grant|otp/i;
const ctx = (requestId: string): CodeTextContext => ({
  requestId,
  action: "bypass in the test session (no time limit)",
  attemptsLeft: 3,
  lockMinutes: 15,
});

describe("placeholder code texts (real set lives in prompts.ts)", () => {
  it("given every situation, when rendered for many requests, then no banned word ever appears", () => {
    const texts = new PlaceholderCodeTexts();
    for (const situation of CODE_TEXT_SITUATIONS)
      for (let i = 0; i < 40; i++) expect(texts.render(situation, ctx(`req-${i}`))).not.toMatch(BANNED);
  });

  it("given the ask, when rendered, then it names the confirmation code, the 6 numbers and the action", () => {
    const text = new PlaceholderCodeTexts().render("ask", ctx("req-1"));
    expect(text).toContain("confirmation code");
    expect(text).toContain("bypass in the test session");
    expect(text).not.toContain("{");
  });

  it("given the same request id twice, when rendered, then the text is identical (even from a fresh instance)", () => {
    const a = new PlaceholderCodeTexts().render("ask", ctx("req-7"));
    const b = new PlaceholderCodeTexts().render("ask", ctx("req-7"));
    const texts = new PlaceholderCodeTexts();
    expect(texts.render("ask", ctx("req-7"))).toBe(a);
    expect(texts.render("ask", ctx("req-7"))).toBe(b);
  });

  it("given two consecutive asks of different requests, when rendered, then the phrasings differ", () => {
    const texts = new PlaceholderCodeTexts();
    const seen: string[] = [];
    for (let i = 0; i < 30; i++) {
      const text = texts.render("ask", ctx(`req-${i}`));
      if (seen.length > 0) expect(text).not.toBe(seen[seen.length - 1]);
      seen.push(text);
    }
    expect(new Set(seen).size).toBeGreaterThanOrEqual(5);
  });

  it("given gate outcomes, when mapped, then each has a situation and a plain accepted maps to granted", () => {
    expect(situationFor({ outcome: "accepted" })).toBe("granted");
    expect(situationFor({ outcome: "wrong" })).toBe("wrong");
    expect(situationFor({ outcome: "wrong", justLocked: true })).toBe("locked");
    expect(situationFor({ outcome: "locked" })).toBe("locked");
    expect(situationFor({ outcome: "replayed" })).toBe("replayed");
    expect(situationFor({ outcome: "expired" })).toBe("expired");
    expect(situationFor({ outcome: "not_enrolled" })).toBe("not_enrolled");
    expect(situationFor({ outcome: "unavailable" })).toBe("unavailable");
  });
});
