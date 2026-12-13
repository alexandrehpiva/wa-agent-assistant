import type { ApiErrorCode } from "../contracts/api.js";

/** A failure the caller can explain to the user. The HTTP layer maps `code` to a status. */
export class ActionError extends Error {
  readonly code: ApiErrorCode;
  /** Structural facts for the caller (a counter, a version); never message text or secrets. */
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(code: ApiErrorCode, message: string, details?: Readonly<Record<string, unknown>>) {
    super(message);
    this.name = "ActionError";
    this.code = code;
    this.details = details;
  }
}

export const notFound = (what: string, id: string): ActionError =>
  new ActionError("not_found", `${what} ${id} was not found`);
