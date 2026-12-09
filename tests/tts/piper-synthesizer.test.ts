/**
 * Piper engine: client against the fake Node worker (same JSON Lines protocol as mlx-audio), the real Python
 * worker in the parts that do not need Piper (invalid request, different voice sha256) and, only with
 * `WA_TTS_PIPER_REAL=1`, real synthesis with the venv installed by `scripts/tts-setup.sh`.
 */
import { execFile, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_PIPER_VOICE, PIPER_VOICES } from "../../src/tts/config.js";
import { isTtsError, type TtsError } from "../../src/tts/errors.js";
import {
  defaultPiperWorkerPath,
  type PiperOptions,
  PiperSynthesizer,
  piperVoiceFiles,
} from "../../src/tts/piper-synthesizer.js";
import type { SynthesisPart, SynthesizedPart } from "../../src/tts/synthesizer.js";
import { defaultPiperModelDir, defaultPiperPython } from "../../src/tts/synthesizer-factory.js";
import { makeTempDir, removeDir, writeFakePython } from "./fixtures.js";

const execFileAsync = promisify(execFile);
const SECRET_TEXT = "confidential text that never goes in argv";

let dir: string;
let workDir: string;
let recordDir: string;
let python: string;
let worker: string;

beforeEach(async () => {
  dir = await makeTempDir();
  workDir = join(dir, "req");
  recordDir = join(dir, "rec");
  await mkdir(workDir, { mode: 0o700 });
  await mkdir(recordDir);
  ({ python, worker } = await writeFakePython(dir));
});
afterEach(() => removeDir(dir));

function parts(count: number): SynthesisPart[] {
  return Array.from({ length: count }, (_, i) => ({
    index: i + 1,
    chunks: [
      { text: i === 0 ? SECRET_TEXT : `parte ${i + 1}.`, pauseAfterMs: 350 },
      { text: "fim.", pauseAfterMs: 0 },
    ],
    chars: 40,
    estimatedSeconds: 3,
  }));
}

function synth(mode: string, extra: Partial<PiperOptions> & { env?: Record<string, string> } = {}) {
  return new PiperSynthesizer({
    python,
    workerPath: worker,
    modelDir: join(dir, "voices"),
    model: DEFAULT_PIPER_VOICE,
    ...extra,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      FAKE_MODE: mode,
      FAKE_RECORD_DIR: recordDir,
      ...extra.env,
    },
  });
}

async function collect(iterable: AsyncIterable<SynthesizedPart>): Promise<SynthesizedPart[]> {
  const out: SynthesizedPart[] = [];
  for await (const part of iterable) out.push(part);
  return out;
}

async function catchTts(promise: Promise<unknown>): Promise<TtsError> {
  try {
    await promise;
  } catch (error) {
    if (isTtsError(error)) return error;
    throw error;
  }
  throw new Error("expected a TtsError");
}

describe("PiperSynthesizer", () => {
  it("Given two parts when synthesizing then each part comes in order with the Piper engine name", async () => {
    const got = await collect(
      synth("ok").synthesize({ parts: parts(2), workDir }, new AbortController().signal),
    );
    expect(got.map((p) => [p.index, p.engine])).toEqual([
      [1, "piper:pt_BR-faber-medium"],
      [2, "piper:pt_BR-faber-medium"],
    ]);
    expect(got[0]?.path).toBe(join(workDir, "part-1.wav"));
  });

  it("Given a request when the worker starts then the text goes only by stdin and argv carries the voice path and its sha256", async () => {
    const modelDir = join(dir, "voices");
    await collect(
      synth("ok", { speed: 1.1, sentenceSilence: 0.25 }).synthesize(
        { parts: parts(1), workDir },
        new AbortController().signal,
      ),
    );
    const argv = JSON.parse(await readFile(join(recordDir, "argv.json"), "utf8")) as string[];
    const voice = PIPER_VOICES[DEFAULT_PIPER_VOICE];
    expect(argv).toEqual([
      "--model",
      join(modelDir, "pt_BR-faber-medium.onnx"),
      "--model-sha256",
      voice?.onnxSha256,
      "--config-sha256",
      voice?.configSha256,
      "--tmp-root",
      workDir,
    ]);
    expect(argv.join(" ")).not.toContain(SECRET_TEXT);
    const stdin = JSON.parse(await readFile(join(recordDir, "stdin.json"), "utf8"));
    expect(stdin).toMatchObject({ speed: 1.1, sentenceSilenceMs: 250 });
    expect(stdin.parts[0].chunks[0].text).toBe(SECRET_TEXT);
    expect(await readFile(join(recordDir, "cwd.txt"), "utf8")).toBe(await realpathOf(workDir));
  });

  it("Given secret-like variables in the environment when the worker starts then they are dropped", async () => {
    await collect(
      synth("ok", { env: { HF_TOKEN: "hf_x", OPENAI_API_KEY: "sk", MY_SECRET: "s" } }).synthesize(
        { parts: parts(1), workDir },
        new AbortController().signal,
      ),
    );
    const env = JSON.parse(await readFile(join(recordDir, "env.json"), "utf8")) as Record<string, string>;
    expect(env.HF_TOKEN).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.MY_SECRET).toBeUndefined();
    expect(env.PYTHONIOENCODING).toBe("utf-8");
  });

  it("Given the owner asks for another tested voice when synthesizing then that voice file and sha256 are used", async () => {
    const got = await collect(
      synth("ok").synthesize(
        { parts: parts(1), workDir, voice: "pt_BR-jeff-medium" },
        new AbortController().signal,
      ),
    );
    const argv = JSON.parse(await readFile(join(recordDir, "argv.json"), "utf8")) as string[];
    expect(argv[1]).toBe(join(dir, "voices", "pt_BR-jeff-medium.onnx"));
    expect(argv[3]).toBe(PIPER_VOICES["pt_BR-jeff-medium"]?.onnxSha256);
    expect(got[0]?.engine).toBe("piper:pt_BR-jeff-medium");
  });

  it("Given a voice outside the tested list when synthesizing or building then it is refused", async () => {
    const error = await catchTts(
      collect(
        synth("ok").synthesize(
          { parts: parts(1), workDir, voice: "pt_PT-tugão-medium" },
          new AbortController().signal,
        ),
      ),
    );
    expect(error.reason).toBe("synthesis_failed");
    expect(() => synth("ok", { model: "pt_PT-tugao-medium" })).toThrow(/tested list/);
    expect(() => synth("ok", { modelDir: "relative/voices" })).toThrow(/absolute/);
  });

  it("Given the worker exits 3 (Piper missing or sha256 different) when synthesizing then it is unavailable", async () => {
    const error = await catchTts(
      collect(synth("exit3").synthesize({ parts: parts(1), workDir }, new AbortController().signal)),
    );
    expect(error.reason).toBe("unavailable");
    expect(error.message).toMatch(/Piper/);
  });

  it("Given no Python at the configured path when synthesizing then it is unavailable", async () => {
    const error = await catchTts(
      collect(
        synth("ok", { python: join(dir, "no-python") }).synthesize(
          { parts: parts(1), workDir },
          new AbortController().signal,
        ),
      ),
    );
    expect(error.reason).toBe("unavailable");
    expect(error.message).toMatch(/Piper Python environment/);
  });

  it("Given a part that fails when synthesizing then the delivered part stays and it fails", async () => {
    const got: SynthesizedPart[] = [];
    const error = await catchTts(
      (async () => {
        for await (const part of synth("fail-second").synthesize(
          { parts: parts(2), workDir },
          new AbortController().signal,
        ))
          got.push(part);
      })(),
    );
    expect(got.map((p) => p.index)).toEqual([1]);
    expect(error.reason).toBe("synthesis_failed");
  });

  it("Given the voice files when checking availability then missing files are named", async () => {
    const s = synth("ok");
    expect((await s.available()).detail).toMatch(/not installed/);
    const files = piperVoiceFiles(join(dir, "voices"), DEFAULT_PIPER_VOICE);
    await mkdir(join(dir, "voices"));
    await writeFile(files.onnx, "x");
    await writeFile(files.config, "{}");
    expect(await s.available()).toMatchObject({ ok: true });
  });
});

async function realpathOf(path: string): Promise<string> {
  const { realpath } = await import("node:fs/promises");
  return realpath(path);
}

const systemPython = ["/usr/bin/python3", "/opt/homebrew/bin/python3"].find((p) => existsSync(p));

describe("wa_piper_worker.py (real worker, no Piper needed)", () => {
  async function runWorker(stdin: string, args: string[]): Promise<{ code: number; stdout: string }> {
    const result = spawnSync(systemPython ?? "python3", ["-I", defaultPiperWorkerPath(), ...args], {
      input: stdin,
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin", PYTHONPYCACHEPREFIX: join(dir, "pycache") },
      timeout: 30_000,
    });
    return { code: result.status ?? -1, stdout: result.stdout };
  }

  function request(out: string): string {
    return JSON.stringify({
      parts: [{ out, chunks: [{ text: "oi.", pauseAfterMs: 0 }] }],
      speed: 1,
      sentenceSilenceMs: 300,
    });
  }

  async function fakeVoice(): Promise<string> {
    const voices = join(dir, "voices");
    await mkdir(voices, { recursive: true });
    const onnx = join(voices, "pt_BR-faber-medium.onnx");
    await writeFile(onnx, "not the real voice");
    await writeFile(`${onnx}.json`, "{}");
    return onnx;
  }

  function args(onnx: string): string[] {
    const voice = PIPER_VOICES[DEFAULT_PIPER_VOICE];
    return [
      "--model",
      onnx,
      "--model-sha256",
      voice?.onnxSha256 ?? "",
      "--config-sha256",
      voice?.configSha256 ?? "",
      "--tmp-root",
      workDir,
    ];
  }

  it("Given an output outside the request folder when the worker runs then it exits 2 and writes nothing", async () => {
    if (!systemPython) return;
    const onnx = await fakeVoice();
    const result = await runWorker(request(join(dir, "part-1.wav")), args(onnx));
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(existsSync(join(dir, "part-1.wav"))).toBe(false);
  });

  it("Given voice files whose sha256 is not the tested one when the worker runs then it exits 3 before loading anything", async () => {
    if (!systemPython) return;
    const onnx = await fakeVoice();
    const result = await runWorker(request(join(workDir, "part-1.wav")), args(onnx));
    expect(result.code).toBe(3);
    expect(result.stdout).toBe("");
  });

  it("Given a model path that is not a Piper voice name when the worker runs then it exits 2", async () => {
    if (!systemPython) return;
    const result = await runWorker(request(join(workDir, "part-1.wav")), args("/etc/passwd"));
    expect(result.code).toBe(2);
  });

  it("Given the worker source when checked by Python then it compiles", async () => {
    if (!systemPython) return;
    await execFileAsync(systemPython, ["-I", "-m", "py_compile", defaultPiperWorkerPath()], {
      env: { PATH: "/usr/bin:/bin", PYTHONPYCACHEPREFIX: join(dir, "pycache") },
    });
  });
});

const REAL = process.env.WA_TTS_PIPER_REAL === "1";

describe.skipIf(!REAL)("Piper for real (WA_TTS_PIPER_REAL=1, venv from scripts/tts-setup.sh)", () => {
  it("Given the installed venv and voice when synthesizing two parts then two pt-BR WAV files come out", async () => {
    const home = homedir();
    const real = new PiperSynthesizer({
      python: defaultPiperPython(home),
      modelDir: defaultPiperModelDir(home),
      model: DEFAULT_PIPER_VOICE,
      workerPath: defaultPiperWorkerPath(),
    });
    expect((await real.available()).ok).toBe(true);
    const got = await collect(
      real.synthesize(
        {
          parts: [
            {
              index: 1,
              chunks: [
                { text: "Bom dia! Este é um teste da voz brasileira.", pauseAfterMs: 350 },
                { text: "Segunda frase.", pauseAfterMs: 0 },
              ],
              chars: 60,
              estimatedSeconds: 5,
            },
            {
              index: 2,
              chunks: [{ text: "Segunda nota.", pauseAfterMs: 0 }],
              chars: 13,
              estimatedSeconds: 2,
            },
          ],
          workDir,
        },
        new AbortController().signal,
      ),
    );
    expect(got.map((p) => p.index)).toEqual([1, 2]);
    for (const part of got) {
      expect((await stat(part.path)).size).toBeGreaterThan(10_000);
      expect(readFileSync(part.path).subarray(0, 4).toString()).toBe("RIFF");
      expect(part.seconds).toBeGreaterThan(0.5);
    }
  }, 60_000);
});
