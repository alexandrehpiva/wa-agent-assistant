import { afterEach, describe, expect, it } from "vitest";
import { earlierOwnerWordsNote, ownerWordsNote } from "../../src/daemon/assistant-parts.js";
import { setLocale } from "../../src/i18n/index.js";

const NOW = Date.UTC(2026, 0, 15, 15, 0, 0);
const AT = NOW - 60_000;

afterEach(() => setLocale("en-US"));

describe("delivery notes shown to the owner follow the configured language", () => {
  describe("given en-US", () => {
    it("when the note is the owner's literal message, then it is in English", () => {
      setLocale("en-US");
      expect(ownerWordsNote()).toBe("I took your message exactly as you wrote it.");
    });

    it("when it is an earlier voice note with an image, then it names the transcript and the image", () => {
      setLocale("en-US");
      const note = earlierOwnerWordsNote(AT, NOW, [{ kind: "voice" }, { kind: "image" }]);
      expect(note).toMatch(
        /^I took your voice note from .+, from the transcript, with the image attached\.$/,
      );
    });
  });

  describe("given pt-BR", () => {
    it("when the note is the owner's literal message, then it is in Portuguese", () => {
      setLocale("pt-BR");
      expect(ownerWordsNote()).toBe("Passei a sua mensagem exatamente como você escreveu.");
    });

    it("when it is earlier typed messages with images, then no English is left", () => {
      setLocale("pt-BR");
      const note = earlierOwnerWordsNote(AT, NOW, [
        { kind: "typed" },
        { kind: "typed" },
        { kind: "image" },
        { kind: "image" },
      ]);
      expect(note).toMatch(
        /^Passei as suas mensagens de .+, exatamente como você escreveu, com as 2 imagens anexadas\.$/,
      );
      expect(note).not.toMatch(/\bI took\b|\byour\b|\bwith\b/);
    });

    it("when it is an earlier voice note, then it says it came from the transcript in Portuguese", () => {
      setLocale("pt-BR");
      expect(earlierOwnerWordsNote(AT, NOW, [{ kind: "voice" }])).toMatch(
        /^Passei o seu áudio de .+, pela transcrição\.$/,
      );
    });
  });
});
