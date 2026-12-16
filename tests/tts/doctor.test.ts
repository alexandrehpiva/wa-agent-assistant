/**
 * The "Text-to-speech" item of `wa doctor` (`ttsDoctorReport`). Python, say and ffmpeg are fakes; the venv probe
 * is injected (nothing imports the real mlx-audio).
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_TTS_CONFIG, PIPER_VOICES, type TtsConfig } from "../../src/tts/config.js";
import {
  ESPEAK_DATA_PATH_LIMIT,
  PIPER_PYTHON_PROBE,
  TTS_PYTHON_PROBE,
  ttsDoctorReport,
} from "../../src/tts/doctor.js";
import { makeTempDir, removeDir, writeFakeFfmpeg, writeFakePython, writeFakeSay } from "./fixtures.js";

let dir: string;
let python: string;
let say: string;
let ffmpeg: string;
let worker: string;
let hfHome: string;
let probes: string[];

function config(over: Partial<TtsConfig> = {}): TtsConfig {
  return {
    ...DEFAULT_TTS_CONFIG,
    engine: "mlx-audio",
    mlxAudio: { ...DEFAULT_TTS_CONFIG.mlxAudio, python, hfHome },
    ...over,
  };
}

function deps(
  probe: { mlxAudio?: string; espeakData?: string | null } | Error = {
    mlxAudio: "0.6.5",
    espeakData: "/venv/lib/python3.12/site-packages/espeakng_loader/espeak-ng-data",
  },
) {
  return {
    home: dir,
    ffmpeg,
    sayCommand: say,
    workerPath: worker,
    env: { PATH: "/usr/bin:/bin" },
    runPython: async (_python: string, code: string) => {
      probes.push(code);
      if (probe instanceof Error) throw probe;
      return `noise from a library\n${JSON.stringify(probe)}\n`;
    },
  };
}

beforeEach(async () => {
  dir = await makeTempDir();
  python = (await writeFakePython(dir)).python;
  say = await writeFakeSay(dir);
  ffmpeg = await writeFakeFfmpeg(dir);
  worker = join(dir, "wa_tts_worker.py");
  await writeFile(worker, "# worker");
  hfHome = join(dir, "hf");
  await mkdir(join(hfHome, "hub", "models--mlx-community--Kokoro-82M-bf16", "snapshots", "a71e4d38b236"), {
    recursive: true,
  });
  probes = [];
});

afterEach(async () => {
  await removeDir(dir);
});

describe("ttsDoctorReport", () => {
  it("Given the venv, the model, espeak-ng, ffmpeg and the say fallback in place, when checking, then it is ok and names engine, voice and versions", async () => {
    const report = await ttsDoctorReport(config(), deps());
    expect(report.ok).toBe(true);
    expect(report.detail).toContain("mlx-audio Kokoro-82M-bf16 voice pm_alex");
    expect(report.detail).toContain("mlx-audio 0.6.5");
    expect(report.detail).toContain("espeak-ng data ok");
    expect(report.detail).toContain("model snapshot a71e4d3");
    expect(report.detail).toContain("fallback say:Luciana ok");
    expect(report.detail).toContain("ffmpeg with libopus");
    expect(probes).toEqual([TTS_PYTHON_PROBE]);
  });

  it("Given voice replies turned off, when checking, then it is ok and says so without probing", async () => {
    const report = await ttsDoctorReport(config({ enabled: false }), deps());
    expect(report).toEqual({ ok: true, detail: "disabled (assistant.tts.enabled is false)" });
    expect(probes).toEqual([]);
  });

  it("Given no venv, when checking, then it warns with the setup command and says the say fallback speaks meanwhile", async () => {
    const report = await ttsDoctorReport(
      config({ mlxAudio: { ...DEFAULT_TTS_CONFIG.mlxAudio, python: join(dir, "nope", "python"), hfHome } }),
      deps(),
    );
    expect(report.ok).toBe(false);
    expect(report.detail).toContain("mlx-audio venv not found");
    expect(report.detail).toContain("voice replies will use say:Luciana meanwhile");
    expect(report.fix).toContain("scripts/tts-setup.sh");
  });

  it("Given a venv whose path to espeak-ng-data is too long, when checking, then it warns about the long path", async () => {
    const long = `/${"x".repeat(ESPEAK_DATA_PATH_LIMIT)}/espeakng_loader/espeak-ng-data`;
    const report = await ttsDoctorReport(config(), deps({ mlxAudio: "0.6.5", espeakData: long }));
    expect(report.ok).toBe(false);
    expect(report.detail).toContain("venv path too long for espeak-ng");
  });

  it("Given import mlx_audio failing, no espeak-ng data or no model snapshot, when checking, then each is reported", async () => {
    const broken = await ttsDoctorReport(config(), deps(new Error("ModuleNotFoundError")));
    expect(broken.detail).toContain("import mlx_audio failed");
    const noEspeak = await ttsDoctorReport(config(), deps({ mlxAudio: "0.6.5", espeakData: null }));
    expect(noEspeak.detail).toContain("espeak-ng data not found");
    const noModel = await ttsDoctorReport(
      config({ mlxAudio: { ...DEFAULT_TTS_CONFIG.mlxAudio, python, hfHome: join(dir, "empty") } }),
      deps(),
    );
    expect(noModel.ok).toBe(false);
    expect(noModel.detail).toContain("speech model Kokoro-82M-bf16 not downloaded");
  });

  it("Given ffmpeg missing, when checking, then it warns with the ffmpeg install command", async () => {
    const report = await ttsDoctorReport(config(), { ...deps(), ffmpeg: join(dir, "no-ffmpeg") });
    expect(report.ok).toBe(false);
    expect(report.fix).toContain("brew install ffmpeg");
  });

  it("Given ffmpeg missing on Linux, when checking, then the hint is apt and not brew", async () => {
    const report = await ttsDoctorReport(config(), {
      ...deps(),
      ffmpeg: join(dir, "no-ffmpeg"),
      platform: "linux",
    });

    expect(report.ok).toBe(false);
    expect(report.fix).toContain("sudo apt install ffmpeg");
    expect(report.fix).not.toContain("brew");
  });

  it("Given the say engine with its voice installed, when checking, then it is ok without probing Python", async () => {
    const report = await ttsDoctorReport(config({ engine: "say" }), deps());
    expect(report.ok).toBe(true);
    expect(report.detail).toContain("say voice Luciana");
    expect(probes).toEqual([]);
  });
});

describe("ttsDoctorReport with Piper ", () => {
  const faber = PIPER_VOICES["pt_BR-faber-medium"];

  function piperConfig(over: Partial<TtsConfig["piper"]> = {}): TtsConfig {
    return {
      ...DEFAULT_TTS_CONFIG,
      piper: { ...DEFAULT_TTS_CONFIG.piper, python, modelDir: join(dir, "voices"), ...over },
    };
  }

  function piperDeps(sha: Record<string, string>, probe: { piper?: string } | Error = { piper: "1.8.0" }) {
    return {
      ...deps(),
      piperWorkerPath: worker,
      runPython: async (_python: string, code: string) => {
        probes.push(code);
        if (probe instanceof Error) throw probe;
        return `${JSON.stringify(probe)}\n`;
      },
      sha256File: async (path: string) => {
        const value = sha[path.split("/").pop() ?? ""];
        if (value === undefined) throw new Error("ENOENT");
        return value;
      },
    };
  }

  const good = {
    "pt_BR-faber-medium.onnx": faber?.onnxSha256 ?? "",
    "pt_BR-faber-medium.onnx.json": faber?.configSha256 ?? "",
  };

  it("Given the venv and the voice files with the tested sha256, when checking, then it is ok and names voice and version", async () => {
    const report = await ttsDoctorReport(piperConfig(), piperDeps(good));
    expect(report.ok).toBe(true);
    expect(report.detail).toContain("piper voice pt_BR-faber-medium");
    expect(report.detail).toContain("piper-tts 1.8.0");
    expect(report.detail).toContain("voice files sha256 ok");
    expect(report.detail).toContain("fallback say:Luciana ok");
    expect(probes).toEqual([PIPER_PYTHON_PROBE]);
  });

  it("Given a voice file changed on disk, when checking, then it warns that the sha256 does not match", async () => {
    const report = await ttsDoctorReport(
      piperConfig(),
      piperDeps({ ...good, "pt_BR-faber-medium.onnx": "0".repeat(64) }),
    );
    expect(report.ok).toBe(false);
    expect(report.detail).toContain("does not match the tested sha256");
  });

  it("Given no venv and no voice files, when checking, then both are reported with the setup command", async () => {
    const report = await ttsDoctorReport(piperConfig({ python: join(dir, "nope", "python") }), piperDeps({}));
    expect(report.ok).toBe(false);
    expect(report.detail).toContain("Piper venv not found");
    expect(report.detail).toContain("Piper voice file missing");
    expect(report.detail).toContain("voice replies will use say:Luciana meanwhile");
    expect(report.fix).toContain("scripts/tts-setup.sh");
  });

  it("Given import piper failing, when checking, then it is reported", async () => {
    const report = await ttsDoctorReport(piperConfig(), piperDeps(good, new Error("ModuleNotFoundError")));
    expect(report.detail).toContain("import piper failed");
  });
});
