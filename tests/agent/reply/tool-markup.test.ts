import { describe, expect, it } from "vitest";
import { containsToolCallMarkup } from "../../../src/agent/reply/tool-markup.js";

describe("tool-call markup in a final answer", () => {
  it("Given an answer that is only a tool call written as text, when checked, then it is markup", () => {
    expect(
      containsToolCallMarkup(
        '\n<invoke name="wa_sessions_inbox_send">\n<parameter name="session">Acme project status</parameter>\n</invoke>',
      ),
    ).toBe(true);
  });

  it("Given other protocol shapes, when checked, then each is markup", () => {
    for (const text of [
      "<function_calls>",
      "</invoke>",
      '<parameter name="x">1</parameter>',
      "<tool_use>",
      '{"type": "tool_use", "name": "x"}',
    ])
      expect(containsToolCallMarkup(text)).toBe(true);
  });

  it("Given ordinary answers that mention tools in words, when checked, then none is markup", () => {
    for (const text of [
      "I left it in the session inbox and it already picked up the note.",
      "The invoke parameter is the session; I will call the tool.",
      "Use <b>bold</b> sparingly.",
    ])
      expect(containsToolCallMarkup(text)).toBe(false);
  });
});
