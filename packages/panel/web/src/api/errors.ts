import type { ApiErrorCode } from "./types.js";

export const NETWORK_ERROR = "network" as const;

export class ApiRequestError extends Error {
  readonly code: ApiErrorCode | typeof NETWORK_ERROR;
  readonly status: number;
  /** Structural facts the server adds to some errors (attempts left, versions). */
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
