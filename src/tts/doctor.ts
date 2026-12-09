/**
 * "Text-to-speech" item of `wa doctor`. Checks the same pieces the daemon assembles, without network and without
 * generating audio. Piper (default): venv Python, `import piper` answering (`python -I -c`, 10 s) and its version,
 * `<voice>.onnx` and `.onnx.json` present with the sha256 from the closed list, worker. mlx-audio: venv Python,
 * `import mlx_audio`, espeak-ng data in the venv (Kokoro) and the length of the path to it (espeak-ng fails with a
 * long path), model snapshot in `hfHome`, worker. Always: ffmpeg with libopus and the `say` voice (fallback).
 * A problem is a `warn` carrying the install command.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { access, readdir } from "node:fs/promises";
import { join } from "node:path";
import { minimalEnv } from "../audio/run-process.js";
import { PIPER_VOICES, TTS_MODELS, type TtsConfig } from "./config.js";
import { defaultWorkerPath, modelCacheDir, modelShortName } from "./mlx-audio-synthesizer.js";
import { OpusEncoder } from "./opus-encoder.js";
import { defaultPiperWorkerPath, piperVoiceFiles } from "./piper-synthesizer.js";
import { SaySynthesizer } from "./say-synthesizer.js";
import {
  defaultPiperModelDir,
  defaultPiperPython,
  defaultTtsHfHome,
  defaultTtsPython,
} from "./synthesizer-factory.js";

export interface TtsDoctorDeps {
  home: string;
  /** Absolute path of ffmpeg (the same one the daemon resolves), or `null` if not found. */
  ffmpeg: string | null;
  env?: NodeJS.ProcessEnv;
  workerPath?: string;
  piperWorkerPath?: string;
  sayCommand?: string;
  /** sha256 of a file (default: streamed read with `node:crypto`). */
  sha256File?: (path: string) => Promise<string>;
  /** Runs `python -I -c <code>` and returns stdout (default: `execFile` with 10 s). */
  runPython?: (python: string, code: string) => Promise<string>;
}

export interface TtsDoctorReport {
  ok: boolean;
  detail: string;
  fix?: string;
}

/**
 * Above this (characters up to `espeak-ng-data`) the venv's espeak-ng fails to load its data (seen with a venv under
 * a very long path); the default `~/.local/share/wa-agent/tts-venv` is well below it.
 */
export const ESPEAK_DATA_PATH_LIMIT = 200;
export const TTS_SETUP_FIX = "Run scripts/tts-setup.sh (docs/ASSISTANT.md, section Voice replies).";
const PROBE_TIMEOUT_MS = 10_000;

/** Venv probe: mlx-audio version, real import and the espeak-ng data folder bundled in the venv. */
export const TTS_PYTHON_PROBE = [
  "import json, importlib.metadata as m",
  'out = {"mlxAudio": m.version("mlx-audio")}',
  "import mlx_audio",
  "try:",
  "    import espeakng_loader",
  '    out["espeakData"] = espeakng_loader.get_data_path()',
  "except Exception:",
  '    out["espeakData"] = None',
  "print(json.dumps(out))",
].join("\n");

/** Piper venv probe: piper-tts version and real import (which loads the bundled espeak-ng). */
export const PIPER_PYTHON_PROBE = [
  "import json, importlib.metadata as m",
  'out = {"piper": m.version("piper-tts")}',
  "from piper import PiperVoice",
  "print(json.dumps(out))",
].join("\n");

function defaultSha256File(path: string): Promise<string> {
  return new Promise((done, fail) => {
    const hash = createHash("sha256");
    createReadStream(path)
      .on("error", fail)
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => done(hash.digest("hex")));
  });
}

function defaultRunPython(env: NodeJS.ProcessEnv): (python: string, code: string) => Promise<string> {
  return (python, code) =>
    new Promise((done, fail) => {
      execFile(
        python,
        ["-I", "-c", code],
        {
          timeout: PROBE_TIMEOUT_MS,
          env: { ...env, HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1", PYTHONDONTWRITEBYTECODE: "1" },
          maxBuffer: 64 * 1024,
        },
        (error, stdout) => (error ? fail(error) : done(stdout)),
      );
    });
}

async function canRun(path: string, mode: number): Promise<boolean> {
  try {
    await access(path, mode);
    return true;
  } catch {
    return false;
  }
}

interface MlxFindings {
  problems: string[];
  facts: string[];
}

async function checkMlxAudio(
  config: TtsConfig,
  deps: TtsDoctorDeps,
  env: NodeJS.ProcessEnv,
): Promise<MlxFindings> {
  const mlx = config.mlxAudio;
  const problems: string[] = [];
  const facts: string[] = [];
  const name = modelShortName(mlx.model);
  const info = TTS_MODELS[mlx.model];
  if (!info) return { problems: [`speech model ${mlx.model} is not in the tested list`], facts };
  if (info.voices.length > 0 && !info.voices.includes(mlx.voice))
    problems.push(`voice ${mlx.voice} does not exist in ${name}`);
  if (info.needsRefAudio && !mlx.refAudio) problems.push(`${name} needs assistant.tts.mlxAudio.refAudio`);
  facts.push(`mlx-audio ${name}${info.voices.length > 0 ? ` voice ${mlx.voice}` : ""}`);

  const python = mlx.python ?? defaultTtsPython(deps.home);
  if (!(await canRun(python, constants.X_OK))) {
    problems.push(`mlx-audio venv not found (${python})`);
  } else {
    try {
      const raw = await (deps.runPython ?? defaultRunPython(env))(python, TTS_PYTHON_PROBE);
      const probe = JSON.parse(raw.trim().split("\n").pop() ?? "{}") as {
        mlxAudio?: string;
        espeakData?: string | null;
      };
      facts.push(`mlx-audio ${probe.mlxAudio ?? "?"}`);
      // Kokoro speaks from espeak-ng phonemes (`pt-br`); the other models do not depend on it.
      if (mlx.model.includes("Kokoro")) {
        if (!probe.espeakData) problems.push("espeak-ng data not found in the venv (espeakng_loader)");
        else if (probe.espeakData.length > ESPEAK_DATA_PATH_LIMIT)
          problems.push(
            `venv path too long for espeak-ng (${probe.espeakData.length} characters to espeak-ng-data, limit ${ESPEAK_DATA_PATH_LIMIT}; use a short venv such as ~/.local/share/wa-agent/tts-venv)`,
          );
        else facts.push("espeak-ng data ok");
      }
    } catch {
      problems.push(`import mlx_audio failed or timed out (${python})`);
    }
  }

  const hfHome = mlx.hfHome ?? defaultTtsHfHome(deps.home);
  const snapshots = await readdir(join(modelCacheDir(hfHome, mlx.model), "snapshots")).catch(() => []);
  if (snapshots.length === 0) problems.push(`speech model ${name} not downloaded (${hfHome})`);
  else facts.push(`model snapshot ${snapshots[0]?.slice(0, 7) ?? "?"}`);

  const worker = deps.workerPath ?? defaultWorkerPath();
  if (!(await canRun(worker, constants.R_OK)))
    problems.push(`speech worker missing (${worker}; run pnpm build)`);
  return { problems, facts };
}

async function checkPiper(
  config: TtsConfig,
  deps: TtsDoctorDeps,
  env: NodeJS.ProcessEnv,
): Promise<MlxFindings> {
  const options = config.piper;
  const problems: string[] = [];
  const facts: string[] = [];
  const info = PIPER_VOICES[options.model];
  if (!info) return { problems: [`Piper voice ${options.model} is not in the tested list`], facts };
  facts.push(`piper voice ${options.model}`);

  const python = options.python ?? defaultPiperPython(deps.home);
  if (!(await canRun(python, constants.X_OK))) {
    problems.push(`Piper venv not found (${python})`);
  } else {
    try {
      const raw = await (deps.runPython ?? defaultRunPython(env))(python, PIPER_PYTHON_PROBE);
      const probe = JSON.parse(raw.trim().split("\n").pop() ?? "{}") as { piper?: string };
      facts.push(`piper-tts ${probe.piper ?? "?"}`);
    } catch {
      problems.push(`import piper failed or timed out (${python})`);
    }
  }

  const files = piperVoiceFiles(options.modelDir ?? defaultPiperModelDir(deps.home), options.model);
  const sha256File = deps.sha256File ?? defaultSha256File;
  let voiceOk = true;
  for (const [path, expected] of [
    [files.onnx, info.onnxSha256],
    [files.config, info.configSha256],
  ] as const) {
    const actual = await sha256File(path).catch(() => null);
    if (actual === null) {
      problems.push(`Piper voice file missing (${path})`);
      voiceOk = false;
    } else if (actual !== expected) {
      problems.push(`Piper voice file does not match the tested sha256 (${path})`);
      voiceOk = false;
    }
  }
  if (voiceOk) facts.push("voice files sha256 ok");

  const worker = deps.piperWorkerPath ?? defaultPiperWorkerPath();
  if (!(await canRun(worker, constants.R_OK)))
    problems.push(`speech worker missing (${worker}; run pnpm build)`);
  return { problems, facts };
}

export async function ttsDoctorReport(config: TtsConfig, deps: TtsDoctorDeps): Promise<TtsDoctorReport> {
  if (!config.enabled) return { ok: true, detail: "disabled (assistant.tts.enabled is false)" };
  const env = deps.env ?? minimalEnv();
  const problems: string[] = [];
  const facts: string[] = [];
  let fix = TTS_SETUP_FIX;

  const say = new SaySynthesizer({
    command: deps.sayCommand,
    voice: config.say.voice,
    rate: config.say.rate,
    env,
  });
  const sayState = config.engine === "say" || config.fallback ? await say.available() : null;

  if (config.engine === "say") {
    if (sayState?.ok) facts.push(sayState.detail);
    else problems.push(sayState?.detail ?? "say is not available");
    fix =
      "Install the pt-BR voice in System Settings > Accessibility > Spoken Content, or choose another assistant.tts.say.voice.";
  } else {
    const mlx =
      config.engine === "piper"
        ? await checkPiper(config, deps, env)
        : await checkMlxAudio(config, deps, env);
    problems.push(...mlx.problems);
    facts.push(...mlx.facts);
    if (sayState)
      facts.push(
        sayState.ok ? `fallback ${say.name} ok` : `fallback ${say.name} missing (${sayState.detail})`,
      );
    if (mlx.problems.length > 0 && sayState?.ok) facts.push(`voice replies will use ${say.name} meanwhile`);
  }

  const encoder = await new OpusEncoder({ command: deps.ffmpeg ?? "ffmpeg", env }).available();
  if (encoder.ok) facts.push("ffmpeg with libopus");
  else {
    problems.push(encoder.detail);
    fix = `Install ffmpeg with libopus (brew install ffmpeg). ${fix}`;
  }

  if (problems.length === 0) return { ok: true, detail: facts.join("; ") };
  return { ok: false, detail: [...problems, ...facts].join("; "), fix };
}
