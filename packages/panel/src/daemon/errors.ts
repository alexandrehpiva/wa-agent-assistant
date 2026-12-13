/** Errors of the daemon client. Messages never carry message text, only structural facts. */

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

  constructor(code: string, message: string) {
    super(`Daemon error ${code}: ${message}`);
    this.name = "DaemonRpcError";
    this.code = code;
  }
}

/** Code used when the answer is not an envelope or does not have the expected shape. */
export const BAD_RESPONSE_CODE = "BAD_RESPONSE";
