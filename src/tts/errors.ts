/** Typed errors of the text-to-speech module. Each maps to an `ErrorCode` and carries a stable `reason`. */
import { type ErrorCode, WaError } from "../core/types.js";

export type TtsFailureReason =
  | "unavailable"
  | "timeout"
  | "too_long"
  | "empty_text"
  | "not_found"
  | "not_self_chat"
  | "synthesis_failed"
  | "encode_failed"
  | "aborted"
  | "busy";

const CODE_BY_REASON: Record<TtsFailureReason, ErrorCode> = {
  unavailable: "UNSUPPORTED",
  timeout: "INTERNAL",
  too_long: "INVALID_INPUT",
  empty_text: "INVALID_INPUT",
  not_found: "NOT_FOUND",
  not_self_chat: "INVALID_INPUT",
  synthesis_failed: "INTERNAL",
  encode_failed: "INTERNAL",
  aborted: "INTERNAL",
  busy: "RATE_LIMITED",
};

/**
 * Speech failure; `message` is safe to show to the account owner ("could not generate the audio: <reason>"), with
 * no paths, no stderr and no spoken text.
 */
export class TtsError extends WaError {
  constructor(
    public readonly reason: TtsFailureReason,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(CODE_BY_REASON[reason], message, { reason, ...details });
    this.name = "TtsError";
  }
}

export function isTtsError(error: unknown): error is TtsError {
  return error instanceof TtsError;
}
