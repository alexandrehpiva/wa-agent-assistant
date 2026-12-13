import type { ApiErrorCode } from "./api.js";

/**
 * A failure the caller can explain to the user. The HTTP layer maps `code` to a status and sends `details` (the typed
 * details of the contract: `locked`, `version_conflict`, `rule_violation`, `rate_limited`...). Lives in `contracts`
 * because the organization engine and the use cases both throw it.
 */
export class ActionError extends Error {
  readonly code: ApiErrorCode;
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(code: ApiErrorCode, message: string, details?: Readonly<Record<string, unknown>>) {
    super(message);
    this.name = "ActionError";
    this.code = code;
    this.details = details;
  }
}
