/** Typed errors of the audio module. Each maps to a kit `ErrorCode` and carries a stable `reason`. */
import { type ErrorCode, WaError } from "../core/types.js";

export type AudioFailureReason =
  | "too_large"
  | "too_long"
  | "empty_transcript"
  | "timeout"
  | "unavailable"
  | "aborted"
  | "unsupported_kind"
  | "conversion_failed"
  | "transcription_failed"
  | "download_failed";

const CODE_BY_REASON: Record<AudioFailureReason, ErrorCode> = {
  too_large: "INVALID_INPUT",
  too_long: "INVALID_INPUT",
  empty_transcript: "INTERNAL",
  timeout: "INTERNAL",
  unavailable: "UNSUPPORTED",
  aborted: "INTERNAL",
  unsupported_kind: "UNSUPPORTED",
  conversion_failed: "INTERNAL",
  transcription_failed: "INTERNAL",
  download_failed: "INTERNAL",
};

/** Audio failure; `message` is safe to show to the account owner ("could not transcribe: <reason>"), with no paths or stderr. */
export class AudioError extends WaError {
  constructor(
    public readonly reason: AudioFailureReason,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(CODE_BY_REASON[reason], message, { reason, ...details });
    this.name = "AudioError";
  }
}

export function isAudioError(error: unknown): error is AudioError {
  return error instanceof AudioError;
}
