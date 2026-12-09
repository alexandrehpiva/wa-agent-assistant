import { describe, expect, it } from "vitest";
import { isBlankReply } from "../../../src/agent/reply/blank-reply.js";

describe("blank final reply", () => {
  it("Given empty, spaces or invisible characters, when checked, then it is blank", () => {
    for (const text of ["", "  \n\t", "\u200B\uFEFF"]) expect(isBlankReply(text)).toBe(true);
  });

  it("Given only markup tags (a lone tag after a tool call), when checked, then it is blank", () => {
    for (const text of ["<br>", "<br/>", " <br />\n", "<p></p>", "<br><br>"])
      expect(isBlankReply(text)).toBe(true);
  });

  it("Given words, code or a comparison, when checked, then it is not blank", () => {
    for (const text of ["Done.", "a <b>bold</b> b", "if x < 3 and y > 2", "<br> ready", "`<br>`", "1<2"])
      expect(isBlankReply(text)).toBe(false);
  });
});
