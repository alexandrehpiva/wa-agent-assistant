/**
 * Failures of a classifier run. `ClassifierOutputError` means the model answered but the answer is unusable
 * (not JSON, no structured output, schema refused). Anything else (command missing, non-zero exit, timeout,
 * an error reported by the run itself) is `ClassifierRunError`: the classifier was unavailable.
 */

/** Value of `classifierFailure` on an unusable answer. The ingestion recognises it by this property only. */
export const INVALID_OUTPUT = "invalid_output";

export class ClassifierRunError extends Error {
  constructor(detail: string) {
    super(`Classifier run failed: ${detail}`);
    this.name = "ClassifierRunError";
  }
}

export class ClassifierOutputError extends Error {
  readonly classifierFailure = INVALID_OUTPUT;

  constructor(detail: string) {
    super(`Classifier output rejected: ${detail}`);
    this.name = "ClassifierOutputError";
  }
}
