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
import { isLinuxLike, type PlatformKind } from "../core/platform.js";
import { t } from "../i18n/index.js";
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
  /** Selects the install hint for ffmpeg (apt on Linux and WSL); absent = macOS text. */
  platform?: PlatformKind;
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
export function ttsSetupFix(): string {
  return t("voice.doctor.ttsSetupFix");
}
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
  if (!info) return { problems: [t("voice.doctor.speechModelNotTested", { model: mlx.model })], facts };
  if (info.voices.length > 0 && !info.voices.includes(mlx.voice))
    problems.push(t("voice.doctor.voiceNotInModel", { voice: mlx.voice, name }));
  if (info.needsRefAudio && !mlx.refAudio) problems.push(t("voice.doctor.needsRefAudio", { name }));
  facts.push(
    info.voices.length > 0
      ? t("voice.doctor.mlxAudioModelVoice", { name, voice: mlx.voice })
      : t("voice.doctor.mlxAudioModel", { name }),
  );

  const python = mlx.python ?? defaultTtsPython(deps.home);
  if (!(await canRun(python, constants.X_OK))) {
    problems.push(t("voice.doctor.venvNotFound", { python }));
  } else {
    try {
      const raw = await (deps.runPython ?? defaultRunPython(env))(python, TTS_PYTHON_PROBE);
      const probe = JSON.parse(raw.trim().split("\n").pop() ?? "{}") as {
        mlxAudio?: string;
        espeakData?: string | null;
      };
      facts.push(t("voice.doctor.mlxAudioVersion", { version: probe.mlxAudio ?? "?" }));
      // Kokoro speaks from espeak-ng phonemes (`pt-br`); the other models do not depend on it.
      if (mlx.model.includes("Kokoro")) {
        if (!probe.espeakData) problems.push(t("voice.doctor.espeakDataNotFound"));
        else if (probe.espeakData.length > ESPEAK_DATA_PATH_LIMIT)
          problems.push(
            t("voice.doctor.venvPathTooLong", {
              length: probe.espeakData.length,
              limit: ESPEAK_DATA_PATH_LIMIT,
            }),
          );
        else facts.push(t("voice.doctor.espeakDataOk"));
      }
    } catch {
      problems.push(t("voice.doctor.mlxImportFailed", { python }));
    }
  }

  const hfHome = mlx.hfHome ?? defaultTtsHfHome(deps.home);
  const snapshots = await readdir(join(modelCacheDir(hfHome, mlx.model), "snapshots")).catch(() => []);
  if (snapshots.length === 0) problems.push(t("voice.doctor.speechModelNotDownloaded", { name, hfHome }));
  else facts.push(t("voice.doctor.modelSnapshot", { snapshot: snapshots[0]?.slice(0, 7) ?? "?" }));

  const worker = deps.workerPath ?? defaultWorkerPath();
  if (!(await canRun(worker, constants.R_OK)))
    problems.push(t("voice.doctor.speechWorkerMissing", { worker }));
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
  if (!info) return { problems: [t("voice.doctor.piperVoiceNotTested", { model: options.model })], facts };
  facts.push(t("voice.doctor.piperVoice", { model: options.model }));

  const python = options.python ?? defaultPiperPython(deps.home);
  if (!(await canRun(python, constants.X_OK))) {
    problems.push(t("voice.doctor.piperVenvNotFound", { python }));
  } else {
    try {
      const raw = await (deps.runPython ?? defaultRunPython(env))(python, PIPER_PYTHON_PROBE);
      const probe = JSON.parse(raw.trim().split("\n").pop() ?? "{}") as { piper?: string };
      facts.push(t("voice.doctor.piperVersion", { version: probe.piper ?? "?" }));
    } catch {
      problems.push(t("voice.doctor.piperImportFailed", { python }));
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
      problems.push(t("voice.doctor.piperVoiceFileMissing", { path }));
      voiceOk = false;
    } else if (actual !== expected) {
      problems.push(t("voice.doctor.piperVoiceFileMismatch", { path }));
      voiceOk = false;
    }
  }
  if (voiceOk) facts.push(t("voice.doctor.voiceFilesOk"));

  const worker = deps.piperWorkerPath ?? defaultPiperWorkerPath();
  if (!(await canRun(worker, constants.R_OK)))
    problems.push(`speech worker missing (${worker}; run pnpm build)`);
  return { problems, facts };
}

export async function ttsDoctorReport(config: TtsConfig, deps: TtsDoctorDeps): Promise<TtsDoctorReport> {
  if (!config.enabled) return { ok: true, detail: t("voice.doctor.disabled") };
  const env = deps.env ?? minimalEnv();
  const problems: string[] = [];
  const facts: string[] = [];
  let fix = ttsSetupFix();

  const say = new SaySynthesizer({
    command: deps.sayCommand,
    voice: config.say.voice,
    rate: config.say.rate,
    env,
  });
  const sayState = config.engine === "say" || config.fallback ? await say.available() : null;

  if (config.engine === "say") {
    if (sayState?.ok) facts.push(sayState.detail);
    else problems.push(sayState?.detail ?? t("voice.doctor.sayNotAvailable"));
    fix = t("voice.doctor.sayVoiceFix");
  } else {
    const mlx =
      config.engine === "piper"
        ? await checkPiper(config, deps, env)
        : await checkMlxAudio(config, deps, env);
    problems.push(...mlx.problems);
    facts.push(...mlx.facts);
    if (sayState)
      facts.push(
        sayState.ok
          ? t("voice.doctor.fallbackReady", { name: say.name })
          : t("voice.doctor.fallbackMissing", { name: say.name, detail: sayState.detail }),
      );
    if (mlx.problems.length > 0 && sayState?.ok)
      facts.push(t("voice.doctor.voiceRepliesWillUse", { name: say.name }));
  }

  const encoder = await new OpusEncoder({ command: deps.ffmpeg ?? "ffmpeg", env }).available();
  if (encoder.ok) facts.push(t("voice.doctor.ffmpegWithLibopus"));
  else {
    problems.push(encoder.detail);
    fix = isLinuxLike(deps.platform ?? "macos")
      ? t("voice.doctor.installFfmpegLibopusApt", { fix })
      : t("voice.doctor.installFfmpegLibopus", { fix });
  }

  if (problems.length === 0) return { ok: true, detail: facts.join("; ") };
  return { ok: false, detail: [...problems, ...facts].join("; "), fix };
}
