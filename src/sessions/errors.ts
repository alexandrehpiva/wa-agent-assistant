/**
 * Errors of the sessions module. They extend `WaError` (the code contract belongs to the core and cannot gain
 * values here): the HTTP/RPC code comes from `code` and the specific reason lives in `reason` and `details.reason`.
 */
import { type ErrorCode, WaError } from "../core/types.js";

export type SessionsErrorReason =
  | "INVALID_SESSION_ID"
  | "SESSION_NOT_FOUND"
  | "SESSION_AMBIGUOUS"
  | "SESSION_OUT_OF_SCOPE"
  | "SESSION_BUSY"
  | "WRITE_SCOPE_DENIED"
  | "DELEGATION_UNAVAILABLE"
  | "DELEGATION_FAILED"
  | "INVALID_REQUEST"
  | "SESSION_NAME_EXISTS";

const CODE_BY_REASON: Record<SessionsErrorReason, ErrorCode> = {
  INVALID_SESSION_ID: "INVALID_INPUT",
  SESSION_NOT_FOUND: "NOT_FOUND",
  SESSION_AMBIGUOUS: "AMBIGUOUS_CHAT",
  SESSION_OUT_OF_SCOPE: "POLICY_DENIED",
  SESSION_BUSY: "POLICY_DENIED",
  WRITE_SCOPE_DENIED: "POLICY_DENIED",
  DELEGATION_UNAVAILABLE: "UNSUPPORTED",
  DELEGATION_FAILED: "DRIVER_ERROR",
  INVALID_REQUEST: "INVALID_INPUT",
  // A visible session with the same name already exists; the descriptor turns this into an `existing_session` reply.
  SESSION_NAME_EXISTS: "INVALID_INPUT",
};

export class SessionsError extends WaError {
  constructor(
    public readonly reason: SessionsErrorReason,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(CODE_BY_REASON[reason], `${reason}: ${message}`, { ...details, reason });
    this.name = "SessionsError";
  }
}
