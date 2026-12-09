/**
 * End to end, in process, with the real pipeline and a real temporary state directory: the owner switches to
 * Portuguese with /lang and keeps using the old commands and words; replies come back in Portuguese; the saved
 * file survives; switching back works. Nothing here touches the real `~/.wa-agent`.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LanguageControl } from "../../src/core/agent-ports.js";
import { readLanguage, saveLanguage } from "../../src/daemon/language-config.js";
import { getLocale, pickLocale, setLocale } from "../../src/i18n/index.js";
import { candidate, createHarness } from "../agent/pipeline/helpers.js";

let dir: string;
const paths = () => ({ stateDir: dir, configPath: join(dir, "config.json") }) as never;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "wa-i18n-"));
  setLocale("en-US");
});
afterEach(async () => {
  setLocale("en-US");
  await rm(dir, { recursive: true, force: true });
});

/** Sends an owner text and waits until the daemon has answered it (replies are produced in the background). */
async function say(h: ReturnType<typeof createHarness>, text: string): Promise<void> {
  const before = h.reply.sent.length;
  await h.send(candidate({ text }));
  for (let i = 0; i < 200 && h.reply.sent.length === before; i++) {
    await h.drain();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function control(): LanguageControl {
  return {
    current: async () => {
      const config = await readLanguage(paths());
      const picked = pickLocale({ config });
      return { locale: picked.locale, from: picked.from };
    },
    save: async (locale) => {
      await saveLanguage(paths(), locale);
      const picked = pickLocale({ config: locale });
      return { locale: picked.locale, from: picked.from };
    },
  } as LanguageControl;
}

describe("owner chat in Portuguese", () => {
  it("Given the default install, When the owner sends /lang pt-BR, Then the answer is in Portuguese, the file is saved and the locale changes", async () => {
    const h = createHarness({ deps: { language: control() } });

    await say(h, "/lang pt-BR");

    expect(h.reply.texts().join("\n")).toContain("português");
    expect(getLocale()).toBe("pt-BR");
    expect(JSON.parse(await readFile(join(dir, "config.json"), "utf8"))).toMatchObject({ language: "pt-BR" });
  });

  it("Given Portuguese is on, When the owner uses the old words, Then each one works and answers in Portuguese", async () => {
    const h = createHarness({
      deps: { language: control(), resumeGuard: async () => undefined },
    });
    await say(h, "/idioma pt-BR");

    await say(h, "/pause saindo");
    await say(h, "/resume");
    await say(h, "/ajuda");
    await say(h, "/novo");
    const texts = h.reply.texts().join("\n");

    expect(texts).toContain("Pausado.");
    expect(texts).toContain("Retomado.");
    expect(texts).toContain("Comandos (tratados sem rodar o assistente)");
    expect(texts).toContain("Vou começar uma conversa nova");
    expect(texts).not.toContain("Paused.");
  });

  it("Given Portuguese is on, When the owner sends /uso, /sim and /não approvals, Then the old words are understood", async () => {
    const h = createHarness({ deps: { language: control() } });
    await say(h, "/lang pt");

    await say(h, "/uso");
    await say(h, "/sim ZZZZ");
    await say(h, "/não ZZZZ");
    const texts = h.reply.texts();

    expect(texts.some((text) => text.includes("O /usage não está disponível"))).toBe(true);
    expect(
      texts.filter((text) => text.includes("Não tenho nenhum pedido esperando com esse código")).length,
    ).toBeGreaterThanOrEqual(1);
    expect(h.runner.requests).toHaveLength(0);
  });

  it("Given Portuguese, When the owner sends /lang en-US, Then it goes back to English and is saved", async () => {
    const h = createHarness({ deps: { language: control() } });
    await say(h, "/lang pt-BR");

    await say(h, "/lang en-US");

    expect(getLocale()).toBe("en-US");
    expect(h.reply.texts().join("\n")).toContain("From now on I reply in English");
    expect(JSON.parse(await readFile(join(dir, "config.json"), "utf8"))).toMatchObject({ language: "en-US" });
  });

  it("Given an unknown language, When the owner sends /lang fr, Then nothing changes and the valid ones are listed", async () => {
    const h = createHarness({ deps: { language: control() } });

    await say(h, "/lang fr");

    expect(getLocale()).toBe("en-US");
    expect(h.reply.texts().join("\n")).toContain("en-US, pt-BR");
  });
});
