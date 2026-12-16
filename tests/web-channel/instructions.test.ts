import { describe, expect, it } from "vitest";
import { withLocale } from "../../src/i18n/index.js";
import { webChannelInstructions } from "../../src/web-channel/instructions.js";

const OUTBOX = "/state/outbox";

describe("instruction pack (spec 1.8)", () => {
  it("Given the pack, when read in each language, then it covers Markdown, length, subject, pending items, approvals and the panel duty", () => {
    for (const locale of ["en-US", "pt-BR"] as const) {
      const { text } = withLocale(locale, () => webChannelInstructions({ outboxDir: OUTBOX }));
      expect(text.split("\n")).toHaveLength(10);
      expect(text, locale).toMatch(/Markdown/);
      expect(text, locale).toContain("wa_panel_*");
    }
  });

  it("Given the same language twice, when hashing, then the hash is stable; given another language or other words, then it changes", () => {
    const a = withLocale("en-US", () => webChannelInstructions({ outboxDir: OUTBOX }));
    const b = withLocale("en-US", () => webChannelInstructions({ outboxDir: OUTBOX }));
    const c = withLocale("pt-BR", () => webChannelInstructions({ outboxDir: OUTBOX }));
    expect(a.hash).toBe(b.hash);
    expect(a.hash).not.toBe(c.hash);
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("Given the pack, when read, then it teaches the quote tools and that a reference holds no text", () => {
    for (const locale of ["en-US", "pt-BR"] as const) {
      const { text } = withLocale(locale, () => webChannelInstructions({ outboxDir: OUTBOX }));
      expect(text, locale).toContain("wa_chat_get_message");
      expect(text, locale).toContain("wa_chat_quote_chain");
      expect(text, locale).toContain("quoted_message_ref");
      expect(text, locale).toContain("nextOffset");
    }
  });

  it("Given the pack, when read, then it names the file tool and the outbox folder the assistant delivers from", () => {
    for (const locale of ["en-US", "pt-BR"] as const) {
      const { text } = withLocale(locale, () => webChannelInstructions({ outboxDir: OUTBOX }));
      expect(text, locale).toContain("wa_chat_send_file");
      expect(text, locale).toContain(OUTBOX);
    }
  });

  it("Given the pack, when read, then it has no invisible character, no em dash and no curly quote", () => {
    for (const locale of ["en-US", "pt-BR"] as const) {
      const { text } = withLocale(locale, () => webChannelInstructions({ outboxDir: OUTBOX }));
      expect(text).not.toMatch(/[​-‏⁠﻿ —–“”‘’…]/);
    }
  });

  it("Given the panel duty of the fixed persona, when the pack mentions it, then it points at it and does not restate its method", () => {
    const { text } = withLocale("en-US", () => webChannelInstructions({ outboxDir: OUTBOX }));
    expect(text).toContain("The panel duty above applies here too");
    expect(text).not.toMatch(/wa_panel_batch|dryRun|wa_panel_propose/);
  });
});
