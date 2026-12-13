/**
 * Errors of the daemon port. They live with the port (not in `daemon/`) so the use cases can tell an assistant that
 * did not answer from one that refused. Messages never carry message text, only structural facts.
 */

export const UnavailableReason = {
  SocketMissing: "socket_missing",
  Refused: "refused",
  Closed: "closed",
  Timeout: "timeout",
} as const;
export type UnavailableReason = (typeof UnavailableReason)[keyof typeof UnavailableReason];

/** The daemon could not be reached (no socket, connection refused or cut, no answer in time). */
export class DaemonUnavailableError extends Error {
  readonly reason: UnavailableReason;

  constructor(reason: UnavailableReason, detail: string) {
    super(`Daemon unavailable (${reason}): ${detail}`);
    this.name = "DaemonUnavailableError";
    this.reason = reason;
  }
}

/** The daemon answered, but with an error envelope (or an answer the panel cannot read). */
export class DaemonRpcError extends Error {
  readonly code: string;
  /** Structural facts the daemon adds to an error (a counter, a reason). Never message text or secrets. */
  readonly details: Readonly<Record<string, unknown>>;

  constructor(code: string, message: string, details: Readonly<Record<string, unknown>> = {}) {
    super(`Daemon error ${code}: ${message}`);
    this.name = "DaemonRpcError";
    this.code = code;
    this.details = details;
  }
}

export { BAD_RESPONSE_CODE } from "@wa-agent/contracts";
