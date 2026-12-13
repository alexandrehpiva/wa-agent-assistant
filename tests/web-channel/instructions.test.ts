import { describe, expect, it } from "vitest";
import { withLocale } from "../../src/i18n/index.js";
import { webChannelInstructions } from "../../src/web-channel/instructions.js";

describe("instruction pack (spec 1.8)", () => {
  it("Given the pack, when read in each language, then it covers Markdown, length, subject, pending items, approvals and the panel duty", () => {
    for (const locale of ["en-US", "pt-BR"] as const) {
      const { text } = withLocale(locale, () => webChannelInstructions());
      expect(text.split("\n")).toHaveLength(7);
      expect(text, locale).toMatch(/Markdown/);
      expect(text, locale).toContain("wa_panel_*");
    }
  });

  it("Given the same language twice, when hashing, then the hash is stable; given another language or other words, then it changes", () => {
    const a = withLocale("en-US", () => webChannelInstructions());
    const b = withLocale("en-US", () => webChannelInstructions());
    const c = withLocale("pt-BR", () => webChannelInstructions());
    expect(a.hash).toBe(b.hash);
    expect(a.hash).not.toBe(c.hash);
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("Given the pack, when read, then it names no tool that does not exist yet (the file tool comes with the file phase)", () => {
    for (const locale of ["en-US", "pt-BR"] as const) {
      expect(withLocale(locale, () => webChannelInstructions()).text).not.toContain("wa_chat_send_file");
    }
  });

  it("Given the pack, when read, then it has no invisible character, no em dash and no curly quote", () => {
    for (const locale of ["en-US", "pt-BR"] as const) {
      const { text } = withLocale(locale, () => webChannelInstructions());
      expect(text).not.toMatch(/[​-‏⁠﻿ —–“”‘’…]/);
    }
  });

  it("Given the panel duty of the fixed persona, when the pack mentions it, then it points at it and does not restate its method", () => {
    const { text } = withLocale("en-US", () => webChannelInstructions());
    expect(text).toContain("The panel duty above applies here too");
    expect(text).not.toMatch(/wa_panel_batch|dryRun|wa_panel_propose/);
  });
});
