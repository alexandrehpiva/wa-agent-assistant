import type { ApiErrorCode } from "./types.js";

export const NETWORK_ERROR = "network" as const;

export class ApiRequestError extends Error {
  readonly code: ApiErrorCode | typeof NETWORK_ERROR;
  readonly status: number;

  constructor(code: ApiErrorCode | typeof NETWORK_ERROR, message: string, status: number) {
    super(message);
    this.name = "ApiRequestError";
    this.code = code;
    this.status = status;
  }
}

export class UnauthorizedError extends ApiRequestError {
  constructor(message: string) {
    super("unauthorized", message, 401);
    this.name = "UnauthorizedError";
  }
}
