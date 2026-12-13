import type { ApiErrorCode } from "./types.js";

export const NETWORK_ERROR = "network" as const;

export class ApiRequestError extends Error {
  readonly code: ApiErrorCode | typeof NETWORK_ERROR;
  readonly status: number;
  /** What the server adds to the code (`rule`, `blockedBy`, `targetKind`...). Read it only after checking the code. */
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: ApiErrorCode | typeof NETWORK_ERROR,
    message: string,
    status: number,
    details: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = "ApiRequestError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export class UnauthorizedError extends ApiRequestError {
  constructor(message: string) {
    super("unauthorized", message, 401);
    this.name = "UnauthorizedError";
  }
}
