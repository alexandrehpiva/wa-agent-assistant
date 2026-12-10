/**
 * Builds the speech engine and the pipeline from the already-validated config (`TtsConfig`), used by the daemon and
 * by `wa doctor`, like the audio `transcriber-factory`:
 * - `engine: "piper"` (default): Piper Python worker with a pt-BR voice from the closed list, with the `say`
 *   fallback (`fallback`);
 * - `engine: "mlx-audio"`: mlx-audio Python worker (Kokoro and similar), with the same fallback;
 * - `engine: "say"`: macOS `say` only.
 * A missing venv Python, a model outside the tested list or a voice the model does not have becomes an
 * "unavailable" piece (the doctor shows the reason; with `fallback`, `say` speaks instead).
 */

import { constants, existsSync } from "node:fs";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { t } from "../i18n/index.js";
import { PIPER_VOICES, TTS_MODELS, type TtsConfig } from "./config.js";
import {
  FallbackSynthesizer,
  type TtsFallbackNotice,
  UnavailableSynthesizer,
} from "./fallback-synthesizer.js";
import { MlxAudioSynthesizer, modelShortName } from "./mlx-audio-synthesizer.js";
import { OpusEncoder } from "./opus-encoder.js";
import { TtsPipeline } from "./pipeline.js";
import { PiperSynthesizer, piperVoiceFiles } from "./piper-synthesizer.js";
import { SaySynthesizer } from "./say-synthesizer.js";
import type { Synthesizer } from "./synthesizer.js";

export interface SynthesizerFactoryDeps {
  home: string;
  /** Base environment of the children (default: each piece's `minimalEnv()`). */
  env?: NodeJS.ProcessEnv;
  /** Path of the mlx-audio worker (default: next to the compiled code). */
  workerPath?: string;
  /** Path of the Piper worker (default: next to the compiled code). */
  piperWorkerPath?: string;
  /** Path of `say` (default `/usr/bin/say`). */
  sayCommand?: string;
  onFallback?: (notice: TtsFallbackNotice) => void;
}

export interface TtsPipelineFactoryDeps extends SynthesizerFactoryDeps {
  /** `<state>/tts-tmp`. */
  tmpRoot: string;
  /** Path of ffmpeg (default: `ffmpeg` on the env PATH). */
  ffmpegCommand?: string;
  /** Redactor of secrets in replies (the daemon injects the `defaultRedactor`). */
  redact?: (text: string) => string;
}

/** mlx-audio venv (outside the repository and the state directory, like the whisper.cpp model). */
export function defaultTtsPython(home: string): string {
  return join(home, ".local", "share", "wa-agent", "tts-venv", "bin", "python");
}

/** Piper venv, separate from the mlx-audio venv. */
export function defaultPiperPython(home: string): string {
  return join(home, ".local", "share", "wa-agent", "piper-venv", "bin", "python");
}

/** Piper voices folder (`<voice>.onnx` and `<voice>.onnx.json`). */
export function defaultPiperModelDir(home: string): string {
  return join(home, ".local", "share", "wa-agent", "piper-voices");
}

/** `HF_HOME` holding the speech model, downloaded once at install time. */
export function defaultTtsHfHome(home: string): string {
  return join(home, ".local", "share", "wa-agent", "hf-cache");
}

async function executable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function saySynthesizer(config: TtsConfig, deps: SynthesizerFactoryDeps): Synthesizer {
  return new SaySynthesizer({
    command: deps.sayCommand,
    voice: config.say.voice,
    rate: config.say.rate,
    env: deps.env,
  });
}

async function mlxAudio(config: TtsConfig, deps: SynthesizerFactoryDeps): Promise<Synthesizer> {
  const mlx = config.mlxAudio;
  const label = `mlx-audio:${modelShortName(mlx.model)}`;
  const info = TTS_MODELS[mlx.model];
  if (!info)
    return new UnavailableSynthesizer(
      label,
      t("voice.synthesizerFactory.speechModelNotTested", { model: mlx.model }),
    );
  if (info.voices.length > 0 && !info.voices.includes(mlx.voice))
    return new UnavailableSynthesizer(
      label,
      t("voice.synthesizerFactory.voiceNotInModel", { voice: mlx.voice, name: modelShortName(mlx.model) }),
    );
  if (mlx.langCode !== info.langCode)
    return new UnavailableSynthesizer(
      label,
      t("voice.synthesizerFactory.languageNotTested", {
        langCode: mlx.langCode,
        name: modelShortName(mlx.model),
        expected: info.langCode,
      }),
    );
  if (info.needsRefAudio && !mlx.refAudio)
    return new UnavailableSynthesizer(
      label,
      t("voice.synthesizerFactory.needsRefAudio", { name: modelShortName(mlx.model) }),
    );
  const python = mlx.python ?? defaultTtsPython(deps.home);
  if (!(await executable(python)))
    return new UnavailableSynthesizer(label, t("voice.synthesizerFactory.mlxAudioNotInstalled", { python }));
  return new MlxAudioSynthesizer({
    python,
    model: mlx.model,
    hfHome: mlx.hfHome ?? defaultTtsHfHome(deps.home),
    voice: info.voices.length > 0 ? mlx.voice : null,
    langCode: mlx.langCode,
    speed: mlx.speed,
    instruct: info.acceptsInstruct ? mlx.instruct : null,
    refAudio: mlx.refAudio,
    timeoutMs: mlx.timeoutSec * 1000,
    workerPath: deps.workerPath,
    env: deps.env,
  });
}

/**
 * Voices a request may ask for (`wa_speak` with `voice`): with Piper, the closed-list voices already installed in
 * the folder (setup installs the configured one; another only if the account owner installs it); with mlx-audio,
 * the model's voices; with `say`, none (fixed voice).
 */
export function ttsVoiceChoices(config: TtsConfig, home: string): string[] {
  if (config.engine === "say") return [];
  if (config.engine === "mlx-audio") return [...(TTS_MODELS[config.mlxAudio.model]?.voices ?? [])];
  const dir = config.piper.modelDir ?? defaultPiperModelDir(home);
  return Object.keys(PIPER_VOICES).filter((voice) => {
    if (voice === config.piper.model) return true;
    const files = piperVoiceFiles(dir, voice);
    return existsSync(files.onnx) && existsSync(files.config);
  });
}

async function piper(config: TtsConfig, deps: SynthesizerFactoryDeps): Promise<Synthesizer> {
  const options = config.piper;
  const label = `piper:${options.model}`;
  if (!PIPER_VOICES[options.model])
    return new UnavailableSynthesizer(
      label,
      t("voice.synthesizerFactory.piperVoiceNotTested", { model: options.model }),
    );
  const python = options.python ?? defaultPiperPython(deps.home);
  if (!(await executable(python)))
    return new UnavailableSynthesizer(label, t("voice.synthesizerFactory.piperNotInstalled", { python }));
  return new PiperSynthesizer({
    python,
    modelDir: options.modelDir ?? defaultPiperModelDir(deps.home),
    model: options.model,
    speed: options.speed,
    sentenceSilence: options.sentenceSilence,
    timeoutMs: options.timeoutSec * 1000,
    workerPath: deps.piperWorkerPath,
    env: deps.env,
  });
}

export async function createSynthesizer(
  config: TtsConfig,
  deps: SynthesizerFactoryDeps,
): Promise<Synthesizer> {
  if (config.engine === "say") return saySynthesizer(config, deps);
  const primary = config.engine === "piper" ? await piper(config, deps) : await mlxAudio(config, deps);
  if (!config.fallback) return primary;
  return new FallbackSynthesizer(primary, saySynthesizer(config, deps), deps.onFallback);
}

/** Pipeline completo (motor + codificador + limites da config). */
export async function createTtsPipeline(
  config: TtsConfig,
  deps: TtsPipelineFactoryDeps,
): Promise<TtsPipeline> {
  return new TtsPipeline({
    synthesizer: await createSynthesizer(config, deps),
    encoder: new OpusEncoder({ command: deps.ffmpegCommand, bitrateKbps: config.bitrateKbps, env: deps.env }),
    tmpRoot: deps.tmpRoot,
    redact: deps.redact,
    maxChars: config.maxChars,
    maxPartSeconds: config.maxPartSeconds,
    maxTotalSeconds: config.maxTotalSeconds,
  });
}
