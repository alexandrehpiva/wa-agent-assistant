/**
 * Tells "the classifier answered with something unusable" (this batch may be poisonous) apart from "the classifier
 * is unavailable" (never skip anything). The ingestion may only import contracts, so it recognises the first kind by
 * a property the classifier's error carries, not by its class.
 */
export const INVALID_OUTPUT = "invalid_output";

export function isInvalidOutput(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { classifierFailure?: unknown }).classifierFailure === INVALID_OUTPUT
  );
}
