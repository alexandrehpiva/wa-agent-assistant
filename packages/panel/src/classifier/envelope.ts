/**
 * Reads the final object printed by `claude -p --output-format json`: with `--json-schema` the structured answer
 * is in `structured_output`. Checks structure only.
 */
import { z } from "zod";
import { type ClassifierOutput, classifierOutputSchema } from "../contracts/ports.js";
import { ClassifierOutputError, ClassifierRunError } from "./errors.js";

const envelopeSchema = z.looseObject({
  type: z.string().optional(),
  subtype: z.string().optional(),
  is_error: z.boolean().optional(),
  structured_output: z.unknown().optional(),
});

export function parseClassifierStdout(stdout: string): ClassifierOutput {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    throw new ClassifierOutputError("the command did not print JSON");
  }
  const envelope = envelopeSchema.safeParse(raw);
  if (!envelope.success) throw new ClassifierOutputError("the command printed JSON that is not an object");
  if (envelope.data.is_error === true) {
    throw new ClassifierRunError(`the run ended with an error (${envelope.data.subtype ?? "no subtype"})`);
  }
  if (envelope.data.structured_output === undefined) {
    throw new ClassifierOutputError("the answer has no structured_output");
  }
  const output = classifierOutputSchema.safeParse(envelope.data.structured_output);
  if (!output.success) {
    // Paths and issue codes only: the values may be message text.
    const where = output.error.issues.map((issue) => `${issue.path.join(".") || "(root)"} ${issue.code}`);
    throw new ClassifierOutputError(`does not match the schema: ${where.slice(0, 5).join("; ")}`);
  }
  return output.data;
}
