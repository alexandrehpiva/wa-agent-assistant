/**
 * Request guards (ADR 0004), run before every route: Host check against DNS rebinding, credential check by
 * route access, and the Origin check on writes made with the owner cookie (CSRF).
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { ActionError } from "../actions/index.js";
import { bearerToken, safeEqual, sessionCookieValue } from "./credentials.js";
import { type HttpDeps, LOOPBACK_HOST, type Role, SESSION_COOKIE } from "./types.js";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

type GuardDeps = Pick<HttpDeps, "ownerToken" | "agentToken" | "port" | "remoteHosts">;

function allowedHosts(port: number, remoteHosts: readonly string[]): Set<string> {
  return new Set([`${LOOPBACK_HOST}:${port}`, `localhost:${port}`, ...remoteHosts]);
}

function allowedOrigins(port: number, remoteHosts: readonly string[]): Set<string> {
  return new Set([
    `http://${LOOPBACK_HOST}:${port}`,
    `http://localhost:${port}`,
    ...remoteHosts.map((host) => `https://${host}`),
  ]);
}

function hasOwnerCookie(request: FastifyRequest, expected: string): boolean {
  const value = request.cookies[SESSION_COOKIE];
  return value !== undefined && safeEqual(value, expected);
}

function hasAgentToken(request: FastifyRequest, agentToken: string): boolean {
  const token = bearerToken(request.headers.authorization);
  return token !== null && safeEqual(token, agentToken);
}

function hasLinkToken(request: FastifyRequest): boolean {
  const token = (request.query as { token?: unknown } | undefined)?.token;
  return typeof token === "string" && token !== "";
}

export function registerGuards(app: FastifyInstance, deps: GuardDeps): void {
  const remoteHosts = deps.remoteHosts ?? [];
  const hosts = allowedHosts(deps.port, remoteHosts);
  const origins = allowedOrigins(deps.port, remoteHosts);
  const expectedCookie = sessionCookieValue(deps.ownerToken);

  app.decorateRequest("role", null);

  app.addHook("onRequest", async (request) => {
    if (!hosts.has(request.headers.host ?? "")) throw new ActionError("forbidden", "Host not allowed");

    const access = request.routeOptions.config?.access;
    if (access === undefined || access === "public") return;

    const ownerOk = hasOwnerCookie(request, expectedCookie);
    const agentOk = hasAgentToken(request, deps.agentToken);
    let role: Role | null = null;
    if (ownerOk && access.includes("owner")) role = "owner";
    else if (agentOk && access.includes("agent")) role = "agent";
    // A download link carries its own proof: the panel only checks that a token is there, the assistant checks the token.
    else if (!ownerOk && !agentOk && access.includes("link") && hasLinkToken(request)) role = "link";

    if (role === null) {
      if (ownerOk || agentOk) throw new ActionError("forbidden", "This credential cannot use this route");
      throw new ActionError("unauthorized", "Authentication required");
    }
    if (role === "owner" && !SAFE_METHODS.has(request.method) && !origins.has(request.headers.origin ?? "")) {
      throw new ActionError("forbidden", "Origin not allowed");
    }
    request.role = role;
  });
}
