/**
 * Schema of `assistant.tts.mlxAudio`: the language is the one tested with the model. With Kokoro only "p" (pt-BR,
 * G2P through espeak-ng); English would make misaki download a spaCy model at run time.
 */
import { describe, expect, it } from "vitest";
import { assistantConfigSchema } from "../../src/policy/assistant-config-schema.js";

const withMlx = (mlxAudio: Record<string, unknown>) => assistantConfigSchema.safeParse({ tts: { mlxAudio } });

describe("assistant.tts.mlxAudio.langCode", () => {
  it("Given the default config when parsing then Kokoro speaks pt-BR (p)", () => {
    const parsed = assistantConfigSchema.parse({});
    expect(parsed.tts.mlxAudio).toMatchObject({ model: "mlx-community/Kokoro-82M-bf16", langCode: "p" });
  });

  it.each(["a", "b", "en-us", "pt", "pt-br"])(
    "Given Kokoro with langCode %s when parsing then it is refused on langCode",
    (langCode) => {
      const result = withMlx({ langCode });
      expect(result.success).toBe(false);
      expect(result.error?.issues.map((issue) => issue.path.join("."))).toContain("tts.mlxAudio.langCode");
    },
  );

  it("Given Kokoro with langCode p when parsing then it is accepted", () => {
    expect(withMlx({ model: "mlx-community/Kokoro-82M-bf16", langCode: "p" }).success).toBe(true);
  });

  it("Given another tested model when parsing then only its own language is accepted", () => {
    const chatterbox = { model: "mlx-community/chatterbox-multilingual-v3", refAudio: "/r.wav" };
    expect(withMlx({ ...chatterbox, langCode: "pt" }).success).toBe(true);
    expect(withMlx({ ...chatterbox, langCode: "p" }).success).toBe(false);
  });
});

describe("assistant.tts.piper", () => {
  const withPiper = (piper: Record<string, unknown>) => assistantConfigSchema.safeParse({ tts: { piper } });

  it("Given the default config when parsing then the engine is Piper with the pt-BR faber voice", () => {
    const parsed = assistantConfigSchema.parse({});
    expect(parsed.tts.engine).toBe("piper");
    expect(parsed.tts.piper).toEqual({
      python: null,
      modelDir: null,
      model: "pt_BR-faber-medium",
      speed: 1,
      sentenceSilence: 0.3,
      timeoutSec: 600,
    });
  });

  it.each(["pt_BR-cadu-medium", "pt_BR-edresson-low", "pt_BR-jeff-medium"])(
    "Given the tested voice %s when parsing then it is accepted",
    (model) => {
      expect(withPiper({ model }).success).toBe(true);
    },
  );

  it.each([
    [{ model: "pt_PT-tugao-medium" }, "tts.piper.model"],
    [{ speed: 2 }, "tts.piper.speed"],
    [{ sentenceSilence: 5 }, "tts.piper.sentenceSilence"],
    [{ modelDir: "relative/voices" }, "tts.piper.modelDir"],
  ])("Given %o when parsing then it is refused on %s", (piper, path) => {
    const result = withPiper(piper);
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path.join("."))).toContain(path);
  });

  it("Given the old mlx-audio engine when parsing then it is still accepted as an option", () => {
    expect(assistantConfigSchema.safeParse({ tts: { engine: "mlx-audio" } }).success).toBe(true);
  });
});
