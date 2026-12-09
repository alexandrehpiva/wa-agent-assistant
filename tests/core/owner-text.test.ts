import { describe, expect, it } from "vitest";
import { safeLine } from "../../src/core/owner-text.js";

describe("safeLine", () => {
  it("Given a direction override hiding the provider id, When reduced, Then the invisible formatting characters are gone", () => {
    const line = safeLine("Teams\u202E)tik-tnega-aw(\u2066x\u2069", 40);
    expect(line).toBe("Teams)tik-tnega-aw(x");
    expect(line).not.toMatch(/\p{Cf}/u);
  });

  it("Given a zero-width space inside a domain, When reduced, Then the dot is still broken so WhatsApp makes no link", () => {
    expect(safeLine("abra evil\u200B.com/x", 40)).toBe("abra evil . com/x");
  });

  it.each([
    ["a full-width dot", "evil\uFF0Ecom"],
    ["an ideographic dot", "evil\u3002com"],
    ["a half-width ideographic dot", "evil\uFF61com"],
  ])("Given %s between words, When reduced, Then it becomes a spaced plain dot", (_label, text) => {
    expect(safeLine(text, 40)).toBe("evil . com");
  });

  it("Given ordinary accented text and a plain domain, When reduced, Then the words stay and the domain is broken", () => {
    expect(safeLine("Organização exemplo.com.br", 60)).toBe("Organização exemplo . com . br");
  });

  it("Given line breaks, quotes and a link scheme, When reduced, Then one line without double quotes nor scheme", () => {
    expect(safeLine('a\n"b"\u2028https://c', 40)).toBe("a 'b' c");
  });

  it("Given a text longer than the limit, When reduced, Then it is cut with an ellipsis", () => {
    expect(safeLine("abcdefghij", 5)).toBe("abcd…");
  });
});
