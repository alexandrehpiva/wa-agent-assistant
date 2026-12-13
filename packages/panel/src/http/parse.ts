import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { ActionError } from "../actions/index.js";

/** The role of an authenticated request. A route without credentials never reaches its handler. */
export function roleOf(request: FastifyRequest): "owner" | "agent" {
  if (request.role === null) throw new ActionError("unauthorized", "Authentication required");
  return request.role;
}

export const limitQuery = (fallback: number, max = 500) =>
  z.coerce.number().int().min(1).max(max).default(fallback);

/** The value `none` stands for "no subject" in query strings. */
export const NO_SUBJECT = "none";
