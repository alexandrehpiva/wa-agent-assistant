import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_TTS_CONFIG, type TtsConfig } from "../../src/tts/config.js";
import { FallbackSynthesizer, UnavailableSynthesizer } from "../../src/tts/fallback-synthesizer.js";
import { MlxAudioSynthesizer } from "../../src/tts/mlx-audio-synthesizer.js";
import { TtsPipeline } from "../../src/tts/pipeline.js";
import { PiperSynthesizer, piperVoiceFiles } from "../../src/tts/piper-synthesizer.js";
import { SaySynthesizer } from "../../src/tts/say-synthesizer.js";
import {
  createSynthesizer,
  createTtsPipeline,
  defaultPiperModelDir,
  defaultPiperPython,
  defaultTtsHfHome,
  defaultTtsPython,
  ttsVoiceChoices,
} from "../../src/tts/synthesizer-factory.js";
import { makeTempDir, removeDir } from "./fixtures.js";

let home: string;
beforeEach(async () => {
  home = await makeTempDir();
});
afterEach(() => removeDir(home));

async function installVenv(): Promise<string> {
  const python = defaultTtsPython(home);
  await mkdir(join(python, ".."), { recursive: true });
  await writeFile(python, "#!/bin/sh\n");
  await chmod(python, 0o755);
  return python;
}

/** Config with the mlx-audio engine (the default is Piper; the Piper tests build their own). */
function config(patch: Partial<TtsConfig> = {}, mlx: Partial<TtsConfig["mlxAudio"]> = {}): TtsConfig {
  return {
    ...DEFAULT_TTS_CONFIG,
    engine: "mlx-audio",
    ...patch,
    mlxAudio: { ...DEFAULT_TTS_CONFIG.mlxAudio, ...mlx },
  };
}

describe("createSynthesizer", () => {
  it("Given the mlx-audio engine and an installed venv when building then it is mlx-audio Kokoro with the say fallback", async () => {
    await installVenv();
    const synth = await createSynthesizer(config(), { home });
    expect(synth).toBeInstanceOf(FallbackSynthesizer);
    expect(synth.name).toBe("mlx-audio:Kokoro-82M-bf16");
  });

  it("Given no fallback when building then it is only mlx-audio, with the default venv and HF cache", async () => {
    const python = await installVenv();
    const synth = await createSynthesizer(config({ fallback: false }), { home });
    expect(synth).toBeInstanceOf(MlxAudioSynthesizer);
    const mlx = synth as MlxAudioSynthesizer;
    expect(mlx.buildArgs("/w")[0]).toBe("-I");
    expect(mlx.buildEnv().HF_HOME).toBe(defaultTtsHfHome(home));
    expect(python).toBe(join(home, ".local", "share", "wa-agent", "tts-venv", "bin", "python"));
  });

  it("Given engine say when building then only say is used, with the configured voice", async () => {
    const synth = await createSynthesizer(config({ engine: "say", say: { voice: "Luciana", rate: 190 } }), {
      home,
    });
    expect(synth).toBeInstanceOf(SaySynthesizer);
    expect(synth.name).toBe("say:Luciana");
  });

  it("Given no venv when building then the primary is an unavailable piece that tells how to install", async () => {
    const synth = await createSynthesizer(config({ fallback: false }), { home });
    expect(synth).toBeInstanceOf(UnavailableSynthesizer);
    expect((await synth.available()).detail).toMatch(/tts-setup\.sh/);
  });

  it.each([
    [{ model: "evil/model" }, /not in the tested list/],
    [{ voice: "af_heart" }, /does not exist/],
    [{ langCode: "a" }, /not the tested one/],
    [{ model: "mlx-community/chatterbox-multilingual-v3", langCode: "pt", refAudio: null }, /refAudio/],
  ])(
    "Given an mlx-audio config %o outside the tested list when building then it is unavailable",
    async (mlx, detail) => {
      await installVenv();
      const synth = await createSynthesizer(config({ fallback: false }, mlx), { home });
      expect(synth).toBeInstanceOf(UnavailableSynthesizer);
      expect((await synth.available()).detail).toMatch(detail);
    },
  );

  it("Given Chatterbox with a reference clip when building then the voice is not sent (the model has none)", async () => {
    await installVenv();
    const synth = (await createSynthesizer(
      config(
        { fallback: false },
        { model: "mlx-community/chatterbox-multilingual-v3", langCode: "pt", refAudio: "/r.wav" },
      ),
      { home },
    )) as MlxAudioSynthesizer;
    const line = JSON.parse(
      synth.buildRequest({
        parts: [{ index: 1, chunks: [{ text: "oi.", pauseAfterMs: 0 }], chars: 3, estimatedSeconds: 1 }],
        workDir: "/w",
      }),
    );
    expect(line).toMatchObject({ voice: null, lang: "pt", refAudio: "/r.wav" });
  });
});

describe("createSynthesizer with Piper", () => {
  async function installPiper(): Promise<string> {
    const python = defaultPiperPython(home);
    await mkdir(join(python, ".."), { recursive: true });
    await writeFile(python, "#!/bin/sh\n");
    await chmod(python, 0o755);
    return python;
  }

  it("Given the defaults and an installed Piper venv when building then it is Piper faber with the say fallback", async () => {
    await installPiper();
    const synth = await createSynthesizer(DEFAULT_TTS_CONFIG, { home });
    expect(synth).toBeInstanceOf(FallbackSynthesizer);
    expect(synth.name).toBe("piper:pt_BR-faber-medium");
  });

  it("Given no fallback when building then it is only Piper, with the default venv and voices folder", async () => {
    const python = await installPiper();
    const synth = await createSynthesizer({ ...DEFAULT_TTS_CONFIG, fallback: false }, { home });
    expect(synth).toBeInstanceOf(PiperSynthesizer);
    expect(python).toBe(join(home, ".local", "share", "wa-agent", "piper-venv", "bin", "python"));
    expect((synth as PiperSynthesizer).buildArgs("/w")[3]).toBe(
      join(defaultPiperModelDir(home), "pt_BR-faber-medium.onnx"),
    );
  });

  it("Given no Piper venv when building then the primary is an unavailable piece that tells how to install", async () => {
    const synth = await createSynthesizer({ ...DEFAULT_TTS_CONFIG, fallback: false }, { home });
    expect(synth).toBeInstanceOf(UnavailableSynthesizer);
    expect((await synth.available()).detail).toMatch(/tts-setup\.sh/);
  });

  it("Given the configured voice and one more installed when listing voice choices then only installed tested voices are offered", async () => {
    expect(ttsVoiceChoices(DEFAULT_TTS_CONFIG, home)).toEqual(["pt_BR-faber-medium"]);
    const jeff = piperVoiceFiles(defaultPiperModelDir(home), "pt_BR-jeff-medium");
    await mkdir(join(jeff.onnx, ".."), { recursive: true });
    await writeFile(jeff.onnx, "x");
    await writeFile(jeff.config, "{}");
    expect(ttsVoiceChoices(DEFAULT_TTS_CONFIG, home)).toEqual(["pt_BR-faber-medium", "pt_BR-jeff-medium"]);
    expect(ttsVoiceChoices(config(), home)).toEqual(["pm_alex", "pf_dora", "pm_santa"]);
    expect(ttsVoiceChoices(config({ engine: "say" }), home)).toEqual([]);
  });
});

describe("createTtsPipeline", () => {
  it("Given the config when building the pipeline then it uses the config engine", async () => {
    const pipeline = await createTtsPipeline(config({ engine: "say" }), {
      home,
      tmpRoot: join(home, "tts-tmp"),
    });
    expect(pipeline).toBeInstanceOf(TtsPipeline);
    expect(pipeline.engine).toBe("say:Luciana");
  });
});
