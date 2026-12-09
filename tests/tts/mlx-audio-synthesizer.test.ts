/**
 * mlx-audio worker client against a fake Node worker speaking the same JSON Lines protocol, and the real Python
 * worker only in the parts that do not need mlx-audio (request validation and missing engine).
 */
import { execFile, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { copyTtsWorker } from "../../scripts/build.mjs";
import { isTtsError, type TtsError } from "../../src/tts/errors.js";
import {
  defaultWorkerPath,
  type MlxAudioOptions,
  MlxAudioSynthesizer,
  modelCacheDir,
} from "../../src/tts/mlx-audio-synthesizer.js";
import type { SynthesisPart, SynthesizedPart } from "../../src/tts/synthesizer.js";
import { isAlive, makeTempDir, removeDir, writeFakePython } from "./fixtures.js";

const run = promisify(execFile);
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
      { text: "fim.", pauseAfterMs: 700 },
    ],
    chars: 40,
    estimatedSeconds: 3,
  }));
}

function synth(mode: string, extra: Partial<MlxAudioOptions> & { env?: Record<string, string> } = {}) {
  return new MlxAudioSynthesizer({
    python,
    workerPath: worker,
    model: "mlx-community/Kokoro-82M-bf16",
    hfHome: join(dir, "hf"),
    voice: "pm_alex",
    langCode: "p",
    ...extra,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      FAKE_MODE: mode,
      FAKE_RECORD_DIR: recordDir,
      ...extra.env,
    },
  });
}

async function collect(
  iterable: AsyncIterable<SynthesizedPart>,
  out: SynthesizedPart[] = [],
): Promise<SynthesizedPart[]> {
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

const signal = () => new AbortController().signal;

describe("MlxAudioSynthesizer protocol", () => {
  it("Given a working worker when synthesizing then every part comes back in order with its file and engine", async () => {
    const result = await collect(synth("ok").synthesize({ parts: parts(3), workDir }, signal()));
    expect(result).toEqual([
      { index: 1, path: join(workDir, "part-1.wav"), seconds: 1.5, engine: "mlx-audio:Kokoro-82M-bf16" },
      { index: 2, path: join(workDir, "part-2.wav"), seconds: 3, engine: "mlx-audio:Kokoro-82M-bf16" },
      { index: 3, path: join(workDir, "part-3.wav"), seconds: 4.5, engine: "mlx-audio:Kokoro-82M-bf16" },
    ]);
  });

  it("Given a request when the worker starts then the text goes only through stdin and argv is fixed", async () => {
    await collect(
      synth("ok").synthesize({ parts: parts(1), workDir, voice: "pf_dora", speed: 1.1 }, signal()),
    );
    const argv = JSON.parse(readFileSync(join(recordDir, "argv.json"), "utf8")) as string[];
    expect(argv).toEqual(["--model", "mlx-community/Kokoro-82M-bf16", "--tmp-root", workDir]);
    expect(argv.join(" ")).not.toContain(SECRET_TEXT);
    const stdin = JSON.parse(readFileSync(join(recordDir, "stdin.json"), "utf8"));
    expect(stdin).toEqual({
      parts: [
        {
          out: join(workDir, "part-1.wav"),
          chunks: [
            { text: SECRET_TEXT, pauseAfterMs: 350 },
            { text: "fim.", pauseAfterMs: 700 },
          ],
        },
      ],
      voice: "pf_dora",
      lang: "p",
      speed: 1.1,
    });
  });

  it("Given the child environment when the worker starts then it is minimal, offline and runs in the request folder", async () => {
    await collect(
      synth("ok", { env: { SECRET_TOKEN: "x" } as Record<string, string> }).synthesize(
        { parts: parts(1), workDir },
        signal(),
      ),
    );
    const env = JSON.parse(readFileSync(join(recordDir, "env.json"), "utf8")) as Record<string, string>;
    expect(env).toMatchObject({ HF_HOME: join(dir, "hf"), HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1" });
    expect(env.SECRET_TOKEN).toBeUndefined();
    expect(readFileSync(join(recordDir, "cwd.txt"), "utf8")).toMatch(/req$/);
  });

  it("Given the default environment when building it then secrets of the daemon do not pass", () => {
    const previous = process.env.WA_FAKE_SECRET;
    const previousToken = process.env.HF_TOKEN;
    process.env.WA_FAKE_SECRET = "s3cr3t";
    process.env.HF_TOKEN = "hf_s3cr3t";
    try {
      const env = new MlxAudioSynthesizer({
        python,
        model: "mlx-community/Kokoro-82M-bf16",
        hfHome: "/h",
        voice: "pm_alex",
        langCode: "p",
      }).buildEnv();
      expect(env.WA_FAKE_SECRET).toBeUndefined();
      expect(env.HF_TOKEN).toBeUndefined();
      expect(env.HF_HUB_OFFLINE).toBe("1");
    } finally {
      if (previous === undefined) delete process.env.WA_FAKE_SECRET;
      else process.env.WA_FAKE_SECRET = previous;
      if (previousToken === undefined) delete process.env.HF_TOKEN;
      else process.env.HF_TOKEN = previousToken;
    }
  });

  it("Given several parts when the first is ready then it is delivered before the next one is generated", async () => {
    const gate = join(dir, "gate");
    const iterator = synth("gate", { env: { FAKE_GATE: gate } })
      .synthesize({ parts: parts(2), workDir }, signal())
      [Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.value).toMatchObject({ index: 1 });
    expect(existsSync(join(workDir, "part-2.wav"))).toBe(false);
    await writeFile(gate, "go");
    const second = await iterator.next();
    expect(second.value).toMatchObject({ index: 2 });
    expect((await iterator.next()).done).toBe(true);
  });

  it("Given a worker that hangs on a part when the part times out then the whole group dies and timeout is raised", async () => {
    const delivered: SynthesizedPart[] = [];
    const error = await catchTts(
      collect(
        synth("hang-second", { timeoutMs: 1500 }).synthesize({ parts: parts(2), workDir }, signal()),
        delivered,
      ),
    );
    expect(error.reason).toBe("timeout");
    expect(delivered.map((p) => p.index)).toEqual([1]);
    const grandchild = Number(await readFile(join(recordDir, "grandchild.pid"), "utf8"));
    await new Promise((r) => setTimeout(r, 300));
    expect(isAlive(grandchild)).toBe(false);
  });

  it("Given a cancel while generating when aborting then the worker is killed and aborted is raised", async () => {
    // The mode hangs on part 2: cancel after receiving the first.
    const ctl = new AbortController();
    const iterator = synth("hang-second").synthesize({ parts: parts(2), workDir }, ctl.signal);
    const seen: number[] = [];
    const failure = catchTts(
      (async () => {
        for await (const part of iterator) {
          seen.push(part.index);
          while (!existsSync(join(recordDir, "grandchild.pid"))) await new Promise((r) => setTimeout(r, 20));
          ctl.abort();
        }
      })(),
    );
    expect((await failure).reason).toBe("aborted");
    expect(seen).toEqual([1]);
    const grandchild = Number(await readFile(join(recordDir, "grandchild.pid"), "utf8"));
    await new Promise((r) => setTimeout(r, 300));
    expect(isAlive(grandchild)).toBe(false);
  });

  it("Given a part that fails in the worker when synthesizing then synthesis_failed comes after the good parts", async () => {
    const delivered: SynthesizedPart[] = [];
    const error = await catchTts(
      collect(synth("fail-second").synthesize({ parts: parts(3), workDir }, signal()), delivered),
    );
    expect(error.reason).toBe("synthesis_failed");
    expect(error.message).not.toMatch(/secret|private/);
    expect(delivered.map((p) => p.index)).toEqual([1]);
  });

  it.each([
    ["crash-second", "synthesis_failed"],
    ["garbage", "synthesis_failed"],
    ["huge", "synthesis_failed"],
    ["no-done", "synthesis_failed"],
    ["out-of-order", "synthesis_failed"],
    ["no-file", "synthesis_failed"],
    ["noisy-after-done", "synthesis_failed"],
    ["exit2", "synthesis_failed"],
    ["exit3", "unavailable"],
  ])("Given a worker in mode %s when synthesizing then the failure is %s", async (mode, reason) => {
    const error = await catchTts(collect(synth(mode).synthesize({ parts: parts(2), workDir }, signal())));
    expect(error.reason).toBe(reason);
  });

  it("Given a Python that does not exist when synthesizing then the engine is unavailable", async () => {
    const error = await catchTts(
      collect(
        synth("ok", { python: join(dir, "nope", "python") }).synthesize(
          { parts: parts(1), workDir },
          signal(),
        ),
      ),
    );
    expect(error.reason).toBe("unavailable");
  });

  it("Given an already cancelled signal when synthesizing then nothing starts", async () => {
    const controller = new AbortController();
    controller.abort();
    const error = await catchTts(
      collect(synth("ok").synthesize({ parts: parts(1), workDir }, controller.signal)),
    );
    expect(error.reason).toBe("aborted");
    expect(existsSync(join(recordDir, "argv.json"))).toBe(false);
  });

  it("Given invalid model, voice or language when constructing then it refuses (nothing reaches argv)", () => {
    const base = {
      python,
      model: "mlx-community/Kokoro-82M-bf16",
      hfHome: "/h",
      voice: "pm_alex",
      langCode: "p",
    };
    expect(() => new MlxAudioSynthesizer({ ...base, model: "/abs/path" })).toThrow(RangeError);
    expect(() => new MlxAudioSynthesizer({ ...base, model: "../x/y" })).toThrow(RangeError);
    expect(() => new MlxAudioSynthesizer({ ...base, model: "--help/x" })).toThrow(RangeError);
    expect(() => new MlxAudioSynthesizer({ ...base, voice: "../../voice.safetensors" })).toThrow(RangeError);
    expect(() => new MlxAudioSynthesizer({ ...base, langCode: "p; rm" })).toThrow(RangeError);
  });

  it("Given a language other than the tested one or a model outside the list when constructing then it refuses", () => {
    const base = {
      python,
      model: "mlx-community/Kokoro-82M-bf16",
      hfHome: "/h",
      voice: "pm_alex",
      langCode: "p",
    };
    for (const langCode of ["a", "b", "en-us", "pt-br", "pt"])
      expect(() => new MlxAudioSynthesizer({ ...base, langCode })).toThrow(RangeError);
    expect(() => new MlxAudioSynthesizer({ ...base, model: "evil/model" })).toThrow(RangeError);
    expect(() => new MlxAudioSynthesizer(base)).not.toThrow();
  });

  it("Given a per-request voice with a path when synthesizing then it is refused before starting", async () => {
    const error = await catchTts(
      collect(synth("ok").synthesize({ parts: parts(1), workDir, voice: "/tmp/x.safetensors" }, signal())),
    );
    expect(error.reason).toBe("synthesis_failed");
    expect(existsSync(join(recordDir, "argv.json"))).toBe(false);
  });
});

describe("MlxAudioSynthesizer.available", () => {
  it("Given Python, worker and the model snapshot when checking then it is ok", async () => {
    const hfHome = join(dir, "hf");
    await mkdir(join(modelCacheDir(hfHome, "mlx-community/Kokoro-82M-bf16"), "snapshots", "abc"), {
      recursive: true,
    });
    expect(await synth("ok").available()).toMatchObject({ ok: true });
  });

  it("Given no model snapshot or no Python when checking then it says what is missing", async () => {
    expect(await synth("ok").available()).toMatchObject({
      ok: false,
      detail: expect.stringContaining("not downloaded"),
    });
    expect(await synth("ok", { python: join(dir, "nope") }).available()).toMatchObject({
      ok: false,
      detail: expect.stringContaining("Python not found"),
    });
  });
});

const systemPython = ["/usr/bin/python3", "/opt/homebrew/bin/python3"].find(
  (p) => existsSync(p) && spawnSync(p, ["-I", "-c", "import json"], { timeout: 10000 }).status === 0,
);

describe.skipIf(!systemPython)("real Python worker (without mlx-audio)", () => {
  const realWorker = defaultWorkerPath();

  async function runWorker(stdin: string, tmpRoot: string, model = "mlx-community/Kokoro-82M-bf16") {
    return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = execFile(
        systemPython ?? "python3",
        ["-I", realWorker, "--model", model, "--tmp-root", tmpRoot],
        { env: { PATH: "/usr/bin:/bin", HF_HUB_OFFLINE: "1", HF_HOME: join(dir, "hf") }, timeout: 20000 },
        (error, stdout, stderr) =>
          resolve({ code: error ? ((error as { code?: number }).code ?? null) : 0, stdout, stderr }),
      );
      child.stdin?.end(stdin);
    });
  }

  const request = (out: string) =>
    JSON.stringify({
      parts: [{ out, chunks: [{ text: SECRET_TEXT, pauseAfterMs: 350 }] }],
      voice: "pm_alex",
      lang: "p",
      speed: 1,
    });

  it("Given an out path outside --tmp-root when the worker reads the request then it refuses with exit 2 and writes nothing", async () => {
    const outside = join(dir, "part-1.wav");
    const result = await runWorker(request(outside), workDir);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(existsSync(outside)).toBe(false);
    expect(result.stderr).not.toContain(SECRET_TEXT);
  });

  it("Given a traversal, a wrong file name or a bad voice when the worker reads the request then it refuses with exit 2", async () => {
    for (const out of [
      join(workDir, "..", "part-1.wav"),
      join(workDir, "audio.wav"),
      "relative/part-1.wav",
    ]) {
      expect((await runWorker(request(out), workDir)).code).toBe(2);
    }
    const badVoice = JSON.stringify({
      parts: [{ out: join(workDir, "part-1.wav"), chunks: [{ text: "oi", pauseAfterMs: 0 }] }],
      voice: "../x",
      lang: "p",
    });
    expect((await runWorker(badVoice, workDir)).code).toBe(2);
    expect((await runWorker("not json", workDir)).code).toBe(2);
    expect((await runWorker(request(join(workDir, "part-1.wav")), workDir, "/etc/passwd")).code).toBe(2);
    expect(await readdir(workDir)).toEqual([]);
  });

  it("Given a language that is not the tested one for the model when the worker reads the request then it refuses with exit 2 before loading anything", async () => {
    const withLang = (lang: string) =>
      JSON.stringify({
        parts: [{ out: join(workDir, "part-1.wav"), chunks: [{ text: "oi", pauseAfterMs: 0 }] }],
        voice: "pm_alex",
        lang,
      });
    for (const lang of ["a", "b", "en-us", "pt"]) {
      const result = await runWorker(withLang(lang), workDir);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain("not a tested pair");
    }
    expect((await runWorker(withLang("p"), workDir, "other/model")).code).toBe(2);
    expect(await readdir(workDir)).toEqual([]);
  });

  it("Given a valid request and no mlx-audio installed when the worker runs then it exits 3 (unavailable)", async () => {
    const hasMlx = spawnSync(systemPython ?? "python3", ["-I", "-c", "import mlx_audio"]).status === 0;
    if (hasMlx) return;
    const result = await runWorker(request(join(workDir, "part-1.wav")), workDir);
    expect(result.code).toBe(3);
    expect(result.stdout).toBe("");
  });
});

describe("build copies the worker (scripts/build.mjs)", () => {
  it("Given the repository when the build copies the workers then dist/tts/worker has both .py and both locks", async () => {
    const out = join(dir, "dist");
    const copied = copyTtsWorker(out);
    expect(copied).toEqual([
      "piper-requirements.lock",
      "requirements.lock",
      "wa_piper_worker.py",
      "wa_tts_worker.py",
    ]);
    expect(readFileSync(join(out, "tts", "worker", "piper-requirements.lock"), "utf8")).toContain(
      "piper-tts==1.8.0",
    );
    expect(readFileSync(join(out, "tts", "worker", "wa_tts_worker.py"), "utf8")).toContain("load_model");
    expect(readFileSync(join(out, "tts", "worker", "requirements.lock"), "utf8")).toContain(
      "mlx-audio==0.6.5",
    );
  });

  it("Given a source tree without the worker when the build copies then it fails (no dist without the worker)", async () => {
    const fakeRoot = join(dir, "repo");
    await mkdir(join(fakeRoot, "src", "tts", "worker"), { recursive: true });
    expect(() => copyTtsWorker(join(dir, "out"), fakeRoot)).toThrow(/no speech worker/);
  });

  it("Given the worker source when checked by Python then it compiles", async () => {
    if (!systemPython) return;
    await run(systemPython, ["-I", "-m", "py_compile", defaultWorkerPath()], {
      env: { PATH: "/usr/bin:/bin", PYTHONPYCACHEPREFIX: join(dir, "pycache") },
    });
  });
});
