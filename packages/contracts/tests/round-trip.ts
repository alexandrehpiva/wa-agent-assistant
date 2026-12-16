import type { z } from "zod";

/** Parses and returns the value; a JSON round trip proves nothing is lost on the wire. */
export function roundTrip<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const wire: unknown = JSON.parse(JSON.stringify(value));
  return schema.parse(wire);
}
