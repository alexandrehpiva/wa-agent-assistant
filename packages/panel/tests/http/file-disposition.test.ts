/** The rule that decides when a chat file may be rendered inline: audio, asked for, and said inline by the assistant. */
import { describe, expect, it } from "vitest";
import { withSafeDisposition } from "../../src/http/file-disposition.js";

const headers = (disposition: string | undefined, type: string): Record<string, string> => ({
  "content-type": type,
  ...(disposition === undefined ? {} : { "content-disposition": disposition }),
});

describe("withSafeDisposition", () => {
  it.each([
    ["audio/webm;codecs=opus", 'inline; filename="a.webm"'],
    ["audio/ogg", "inline"],
    ["AUDIO/MP4", 'Inline; filename="a.m4a"'],
  ])("Given %s asked inline and served inline, Then it stays inline", (type, disposition) => {
    expect(withSafeDisposition(headers(disposition, type), true)["content-disposition"]).toBe(disposition);
  });

  it.each([
    ["application/pdf", 'inline; filename="a.pdf"', 'attachment; filename="a.pdf"'],
    ["text/html", "inline", "attachment"],
    ["image/svg+xml", 'inline; filename="a.svg"', 'attachment; filename="a.svg"'],
    ["", "inline", "attachment"],
  ])(
    "Given %s asked inline and served inline, Then it becomes an attachment",
    (type, disposition, expected) => {
      expect(withSafeDisposition(headers(disposition, type), true)["content-disposition"]).toBe(expected);
    },
  );

  it("Given audio not asked inline, or an assistant that says attachment or nothing, Then it is an attachment and the file name is kept", () => {
    expect(
      withSafeDisposition(headers('inline; filename="a.ogg"', "audio/ogg"), false)["content-disposition"],
    ).toBe('attachment; filename="a.ogg"');
    expect(
      withSafeDisposition(headers('attachment; filename="a.ogg"', "audio/ogg"), true)["content-disposition"],
    ).toBe('attachment; filename="a.ogg"');
    expect(withSafeDisposition(headers(undefined, "audio/ogg"), true)["content-disposition"]).toBe(
      "attachment",
    );
  });

  it("Given other headers, Then they are passed on untouched", () => {
    const out = withSafeDisposition(
      { ...headers("attachment", "application/pdf"), "content-length": "9" },
      false,
    );
    expect(out["content-length"]).toBe("9");
    expect(out["content-type"]).toBe("application/pdf");
  });
});
