export {
  CHARS_PER_SECOND,
  type PartPlan,
  type PlannedPart,
  type PlanOptions,
  planParts,
  splitSentences,
  type TextChunk,
  TRUNCATION_NOTICE,
  toChunks,
} from "./chunker.js";
export {
  DEFAULT_PIPER_VOICE,
  DEFAULT_TTS_CONFIG,
  DEFAULT_TTS_MODEL,
  PIPER_VOICES,
  PIPER_VOICES_REVISION,
  type PiperVoiceInfo,
  TTS_ENGINES,
  TTS_MODELS,
  TTS_SPEED_MAX,
  TTS_SPEED_MIN,
  type TtsConfig,
  type TtsEngine,
  type TtsMlxAudioConfig,
  type TtsModelInfo,
  type TtsPiperConfig,
  type TtsSayConfig,
} from "./config.js";
export {
  ESPEAK_DATA_PATH_LIMIT,
  PIPER_PYTHON_PROBE,
  TTS_PYTHON_PROBE,
  TTS_SETUP_FIX,
  type TtsDoctorDeps,
  type TtsDoctorReport,
  ttsDoctorReport,
} from "./doctor.js";
export { isTtsError, TtsError, type TtsFailureReason } from "./errors.js";
export {
  FallbackSynthesizer,
  type TtsFallbackNotice,
  UnavailableSynthesizer,
} from "./fallback-synthesizer.js";
export {
  type LineProcess,
  type LineProcessExit,
  type LineProcessOptions,
  spawnLineProcess,
} from "./line-process.js";
export {
  DEFAULT_MLX_AUDIO_TIMEOUT_MS,
  defaultWorkerPath,
  type MlxAudioOptions,
  MlxAudioSynthesizer,
  modelCacheDir,
  modelShortName,
} from "./mlx-audio-synthesizer.js";
export {
  bindTts,
  type SpeakAccepted,
  type SpeakDryRun,
  type SpeakDryRunPart,
  type SpeakInput,
  speakInput,
  speakToolInput,
  type TtsBinding,
  type TtsOff,
  ttsModule,
} from "./module.js";
export { cardinal, normalizePtBr, ordinal, SPOKEN_ACRONYMS } from "./normalize-ptbr.js";
export { type EncodedVoice, OpusEncoder, type OpusEncoderOptions, waveformFromPcm } from "./opus-encoder.js";
export {
  DEFAULT_TTS_MAX_CHARS,
  type SpeakOptions,
  type SpokenPart,
  sweepTtsTmp,
  TtsPipeline,
  type TtsPipelineOptions,
  type TtsPrepared,
  type VoiceEncoder,
} from "./pipeline.js";
export {
  DEFAULT_PIPER_TIMEOUT_MS,
  defaultPiperWorkerPath,
  type PiperOptions,
  PiperSynthesizer,
  piperVoiceFiles,
} from "./piper-synthesizer.js";
export { DEFAULT_SAY_VOICE, SaySynthesizer, type SaySynthesizerOptions } from "./say-synthesizer.js";
export type { SynthesisPart, SynthesisRequest, SynthesizedPart, Synthesizer } from "./synthesizer.js";
export {
  createSynthesizer,
  createTtsPipeline,
  defaultPiperModelDir,
  defaultPiperPython,
  defaultTtsHfHome,
  defaultTtsPython,
  type SynthesizerFactoryDeps,
  type TtsPipelineFactoryDeps,
  ttsVoiceChoices,
} from "./synthesizer-factory.js";
export {
  parseWorkerLine,
  runSpeechWorker,
  WORKER_EXIT_INVALID,
  WORKER_EXIT_UNAVAILABLE,
  type WorkerRun,
} from "./worker-protocol.js";
