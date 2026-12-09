/**
 * Validated shape of the `assistant.tts` config. The zod schema lives in `src/policy/assistant-config-schema.ts`
 * and produces exactly this type; here live the defaults and the closed list of tested models, which the schema
 * uses to validate `model`, `voice` and `langCode`.
 */

export interface TtsMlxAudioConfig {
  /** `null` = `~/.local/share/wa-agent/tts-venv/bin/python`. */
  python: string | null;
  /** `null` = `~/.local/share/wa-agent/hf-cache`. */
  hfHome: string | null;
  /** One of the repositories in `TTS_MODELS`. */
  model: string;
  /** One of the model's voices in `TTS_MODELS`. */
  voice: string;
  langCode: string;
  /** 0.8 to 1.3. */
  speed: number;
  /** Only for models that accept it (Qwen3/OmniVoice). */
  instruct: string | null;
  /** Chatterbox/Qwen3 Base only: absolute path of a reference clip. */
  refAudio: string | null;
  timeoutSec: number;
}

export interface TtsPiperConfig {
  /** `null` = `~/.local/share/wa-agent/piper-venv/bin/python`. */
  python: string | null;
  /** Folder with `<voice>.onnx` and `<voice>.onnx.json`; `null` = `~/.local/share/wa-agent/piper-voices`. */
  modelDir: string | null;
  /** One of the voices in `PIPER_VOICES`. */
  model: string;
  /** 0.8 to 1.3 (becomes `length_scale = 1 / speed` in Piper). */
  speed: number;
  /** Silence between sentences of the same chunk, in seconds (0 to 2). */
  sentenceSilence: number;
  timeoutSec: number;
}

export interface TtsSayConfig {
  voice: string;
  /** Words per minute; `null` = the voice's own pace. */
  rate: number | null;
}

/** Piper is the default (native pt-BR voice); mlx-audio (Kokoro and similar) is an option; `say` is the fallback. */
export const TTS_ENGINES = ["piper", "mlx-audio", "say"] as const;
export type TtsEngine = (typeof TTS_ENGINES)[number];

export interface TtsConfig {
  enabled: boolean;
  engine: TtsEngine;
  /** Primary engine missing/broken: falls back to `say` (not on timeout). */
  fallback: boolean;
  piper: TtsPiperConfig;
  mlxAudio: TtsMlxAudioConfig;
  say: TtsSayConfig;
  /** Longer text is cut with a spoken notice. */
  maxChars: number;
  maxPartSeconds: number;
  maxTotalSeconds: number;
  bitrateKbps: number;
}

export interface TtsModelInfo {
  /** Accepted voices (the first is the default). Empty = the model does not use a named voice. */
  voices: readonly string[];
  langCode: string;
  /** Requires `refAudio` (the accent comes from the reference). */
  needsRefAudio: boolean;
  acceptsInstruct: boolean;
  license: string;
}

export interface PiperVoiceInfo {
  /** sha256 of `<voice>.onnx` (equal to the LFS oid on Hugging Face `rhasspy/piper-voices`). */
  onnxSha256: string;
  /** sha256 of `<voice>.onnx.json` (its git oid was checked against Hugging Face). */
  configSha256: string;
  /** Path of the voice in the `rhasspy/piper-voices` repository (for the setup download). */
  repoPath: string;
  sampleRate: number;
  /** License of the voice's dataset (the Piper engine itself is GPL-3.0). */
  license: string;
}

/** Revision of `rhasspy/piper-voices` against which the voices below were verified (2026-11-25). */
export const PIPER_VOICES_REVISION = "5ec43b186ef915a195d3ddbcfd9916e76c503c3f";

/**
 * Piper pt-BR voices, a closed list: the four `pt_BR` voices of `rhasspy/piper-voices`, downloaded and verified
 * against Hugging Face. `faber` is the default; the others are there for comparison. All of them speak from the
 * `pt-br` phonemes of the espeak-ng bundled in piper-tts.
 */
export const PIPER_VOICES: Readonly<Record<string, PiperVoiceInfo>> = {
  "pt_BR-faber-medium": {
    onnxSha256: "75e913eb463db0b6ac7ddf68d3e4c9ac19ace36dc3b710a81039b448352b8ffc",
    configSha256: "6b6801319e5a70aa4d75c63343515f55d1cd671ecd1ac511586bc16216812261",
    repoPath: "pt/pt_BR/faber/medium",
    sampleRate: 22_050,
    license: "CC0 (voice dataset)",
  },
  "pt_BR-cadu-medium": {
    onnxSha256: "d5a662e3f606d5a49dd29ba9ce90c304ae45dd9543f8b0c773bcb0de282499de",
    configSha256: "28c27ae86debf5e304176c5be533bbb3a483e456f42272eeb7dbfede48dae741",
    repoPath: "pt/pt_BR/cadu/medium",
    sampleRate: 22_050,
    license: "CC0 (voice dataset)",
  },
  "pt_BR-edresson-low": {
    onnxSha256: "de4cecee38b30bb1a6378a337af605d59f0c377df702c6a6752870db8991cd84",
    configSha256: "f138992d2e777d1e3aa0bbb14c2d324307b0f342c1bcf20978765b3bea506c56",
    repoPath: "pt/pt_BR/edresson/low",
    sampleRate: 16_000,
    license: "CC BY 4.0 (voice dataset)",
  },
  "pt_BR-jeff-medium": {
    onnxSha256: "82ddcdb01a0342f078bd89ce2815eda27185818d15e15f06fb9a72ac3bce94e1",
    configSha256: "8dc6e33760a02bc217ae83f8a8ede973c08b0e46c240f48f7f9fb9f0dbe45e0b",
    repoPath: "pt/pt_BR/jeff/medium",
    sampleRate: 22_050,
    license: "CC0 (voice dataset)",
  },
};

export const DEFAULT_PIPER_VOICE = "pt_BR-faber-medium";

/**
 * Tested mlx-audio models. Closed list: switching model is a config change, but only to one of these. It is not
 * the default because the Portuguese Kokoro voices sound European rather than Brazilian.
 */
export const TTS_MODELS: Readonly<Record<string, TtsModelInfo>> = {
  "mlx-community/Kokoro-82M-bf16": {
    voices: ["pm_alex", "pf_dora", "pm_santa"],
    langCode: "p",
    needsRefAudio: false,
    acceptsInstruct: false,
    license: "Apache-2.0",
  },
  "mlx-community/chatterbox-multilingual-v3": {
    voices: [],
    langCode: "pt",
    needsRefAudio: true,
    acceptsInstruct: false,
    license: "MIT",
  },
  // Qwen3 language code in mlx-audio: "auto" is the library default [not confirmed for pt-BR].
  "mlx-community/Qwen3-TTS-12Hz-1.7B-CustomVoice-bf16": {
    voices: ["serena", "ryan"],
    langCode: "auto",
    needsRefAudio: false,
    acceptsInstruct: true,
    license: "Apache-2.0",
  },
};

export const DEFAULT_TTS_MODEL = "mlx-community/Kokoro-82M-bf16";

export const DEFAULT_TTS_CONFIG: TtsConfig = {
  enabled: true,
  engine: "piper",
  fallback: true,
  piper: {
    python: null,
    modelDir: null,
    model: DEFAULT_PIPER_VOICE,
    speed: 1.0,
    sentenceSilence: 0.3,
    timeoutSec: 600,
  },
  mlxAudio: {
    python: null,
    hfHome: null,
    model: DEFAULT_TTS_MODEL,
    voice: "pm_alex",
    langCode: "p",
    speed: 1.0,
    instruct: null,
    refAudio: null,
    timeoutSec: 900,
  },
  say: { voice: "Luciana", rate: null },
  maxChars: 20_000,
  maxPartSeconds: 300,
  maxTotalSeconds: 1800,
  bitrateKbps: 32,
};

/** `speed` limits (config and request). */
export const TTS_SPEED_MIN = 0.8;
export const TTS_SPEED_MAX = 1.3;
