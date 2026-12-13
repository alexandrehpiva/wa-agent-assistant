import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { ActionError } from "../actions/index.js";
import { AGENT_ACTOR_HEADER, AGENT_HEADER_ACTORS, OrganizeActor } from "../contracts/domain.js";

/** The role of an authenticated request. A route without credentials never reaches its handler. */
export function roleOf(request: FastifyRequest): "owner" | "agent" {
  if (request.role === null) throw new ActionError("unauthorized", "Authentication required");
  // A download link opens one file and nothing else: no route that asks who wrote something takes it.
  if (request.role === "link") throw new ActionError("forbidden", "This credential cannot use this route");
  return request.role;
}

/**
 * The author of a write (spec section 2): the owner cookie is `owner`; the agent token is `assistant` or `session` by
 * the header `X-Panel-Actor`, and a missing or other value is `session`, the more restricted of the two.
 */
export function organizeActorOf(request: FastifyRequest): OrganizeActor {
  if (roleOf(request) === "owner") return OrganizeActor.Owner;
  const header = request.headers[AGENT_ACTOR_HEADER];
  const value = Array.isArray(header) ? header[0] : header;
  return AGENT_HEADER_ACTORS.find((actor) => actor === value) ?? OrganizeActor.Session;
}

export const limitQuery = (fallback: number, max = 500) =>
  z.coerce.number().int().min(1).max(max).default(fallback);

/** The value `none` stands for "no subject" in query strings. */
export const NO_SUBJECT = "none";
