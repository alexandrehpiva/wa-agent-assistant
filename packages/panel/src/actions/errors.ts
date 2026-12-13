import type { ApiErrorCode } from "../contracts/api.js";

/** A failure the caller can explain to the user. The HTTP layer maps `code` to a status. */
export class ActionError extends Error {
  readonly code: ApiErrorCode;

  constructor(code: ApiErrorCode, message: string) {
    super(message);
    this.name = "ActionError";
    this.code = code;
  }
}

export const notFound = (what: string, id: string): ActionError =>
  new ActionError("not_found", `${what} ${id} was not found`);
