/**
 * The MCP server registers a tool with an object schema. Four inputs of the contract are unions (a folder or subject
 * edit picks the value by `field`, undo and find-similar take exactly one of two ids): this builds, from the same
 * contract schema, the flat object the model sees. A field present in every option and required in all of them stays
 * required; any other field becomes optional. The union itself stays the schema of the RPC route, so "exactly one of"
 * and "this value for that field" are still enforced there, once, from the contract.
 */

import { z } from "zod";

/** The object schema of an input: the schema itself when it is an object, the merge of its options when it is a union. */
export function flatObjectOf(schema: z.ZodType): z.ZodObject {
  if (schema instanceof z.ZodObject) return schema;
  if (!(schema instanceof z.ZodUnion))
    throw new Error("A panel tool input must be an object or a union of objects.");
  const options = (schema.options as z.ZodType[]).map(flatObjectOf);
  const keys = [...new Set(options.flatMap((option) => Object.keys(option.shape)))];
  const shape: Record<string, z.ZodType> = {};
  for (const key of keys) {
    const parts = options.flatMap((option) => (key in option.shape ? [option.shape[key] as z.ZodType] : []));
    const distinct = [...new Set(parts)];
    const merged =
      distinct.length === 1 ? (distinct[0] as z.ZodType) : z.union(distinct as [z.ZodType, z.ZodType]);
    const required = options.every(
      (option) => key in option.shape && !(option.shape[key] as z.ZodType).isOptional(),
    );
    shape[key] = required ? merged : merged.optional();
  }
  return z.object(shape);
}
