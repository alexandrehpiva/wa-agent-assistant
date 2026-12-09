export { AudioError, type AudioFailureReason, isAudioError } from "./errors.js";
export {
  type FallbackNotice,
  FallbackTranscriber,
  UnavailableTranscriber,
} from "./fallback-transcriber.js";
export { CONVERTED_FILE_NAME, FfmpegConverter, type FfmpegConverterOptions } from "./ffmpeg-converter.js";
export { type AudioBinding, audioModule, bindAudioPipeline, type TranscribeRouteOutput } from "./module.js";
export {
  AudioPipeline,
  type AudioPipelineOptions,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_SECONDS,
  type TranscriptResult,
} from "./pipeline.js";
export { minimalEnv, runProcess } from "./run-process.js";
export { SerialQueue } from "./serial-queue.js";
export {
  parseTranscribeCliOutput,
  type TranscribeCliOptions,
  TranscribeCliTranscriber,
} from "./transcribe-cli-transcriber.js";
export {
  createTranscriber,
  defaultWhisperModelDir,
  type TranscriberFactoryDeps,
  type TranscriberSettings,
  whisperModelPath,
} from "./transcriber-factory.js";
export { parseWavDurationMs, wavDurationMs } from "./wav.js";
export {
  DEFAULT_WHISPER_CPP_TIMEOUT_MS,
  modelLabel,
  parseWhisperCppJson,
  parseWhisperCppStdout,
  type WhisperCppOptions,
  WhisperCppTranscriber,
  whisperLanguage,
} from "./whisper-cpp-transcriber.js";
