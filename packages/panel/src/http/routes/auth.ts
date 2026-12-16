import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { safeEqual, sessionCookieValue } from "../credentials.js";
import { sendError } from "../errors.js";
import { ONCE_LINK_TTL_MS, verifyOnceToken } from "../once-link.js";
import { checkTailnetOwner, type TailnetLoginPolicy } from "../tailnet-login.js";
import { refusedPage, signedInPage } from "../tailnet-pages.js";
import { SESSION_COOKIE, SESSION_MAX_AGE_SECONDS } from "../types.js";

const querySchema = z.union([z.object({ token: z.string().min(1) }), z.object({ once: z.string().min(1) })]);

/** `tailscale serve` and other HTTPS proxies tell the panel the original scheme in this header. */
function cameByHttps(request: FastifyRequest): boolean {
  const header = request.headers["x-forwarded-proto"];
  const value = Array.isArray(header) ? header[0] : header;
  return value?.split(",")[0]?.trim().toLowerCase() === "https";
}

/**
 * Trades the owner token, or a one-time token (ADR 0005), for the session cookie and redirects to the panel
 * without the token in the URL. A one-time token works once: its nonce is remembered until it expires. The
 * memory is lost on restart, so tokens issued before this process started are refused too.
 */
export function authRoutes(
  app: FastifyInstance,
  ownerToken: string,
  tailnet: TailnetLoginPolicy,
  now: () => number = Date.now,
): void {
  const cookieValue = sessionCookieValue(ownerToken);
  /** nonce -> expiry (epoch ms) of the one-time tokens already used. */
  const usedNonces = new Map<string, number>();
  const startedAt = now();

  function acceptsOnce(token: string): boolean {
    const current = now();
    for (const [nonce, expiresAt] of usedNonces) if (expiresAt <= current) usedNonces.delete(nonce);
    const claims = verifyOnceToken(ownerToken, token, current);
    if (claims === null || usedNonces.has(claims.nonce)) return false;
    if (claims.expiresAt - ONCE_LINK_TTL_MS < startedAt) return false;
    usedNonces.set(claims.nonce, claims.expiresAt);
    return true;
  }

  function setSession(request: FastifyRequest, reply: FastifyReply): void {
    reply.setCookie(SESSION_COOKIE, cookieValue, {
      httpOnly: true,
      sameSite: "strict",
      secure: cameByHttps(request),
      path: "/",
      maxAge: SESSION_MAX_AGE_SECONDS,
    });
  }

  function signIn(request: FastifyRequest, reply: FastifyReply): FastifyReply {
    setSession(request, reply);
    return reply.header("cache-control", "no-store").redirect("/", 303);
  }

  // No HEAD route: a link checker probing with HEAD must not spend a one-time token.
  app.get("/auth", { exposeHeadRoute: false, config: { access: "public" } }, async (request, reply) => {
    const parsed = querySchema.safeParse(request.query);
    const accepted =
      parsed.success &&
      ("token" in parsed.data ? safeEqual(parsed.data.token, ownerToken) : acceptsOnce(parsed.data.once));
    if (!accepted) return sendError(reply, "unauthorized", "Invalid token");
    return signIn(request, reply);
  });

  // Identity sign-in: no token anywhere. Any request that does not meet every condition gets 401.
  // The answer is a page, not a redirect: the browser then starts the next navigation itself, from this
  // origin, so the SameSite=Strict cookie goes along even when the first visit came from another app.
  app.get("/auth/tailnet", { config: { access: "public" } }, async (request, reply) => {
    reply.header("cache-control", "no-store").type("text/html; charset=utf-8");
    const check = checkTailnetOwner(request, tailnet);
    if (!(check.hostAllowed && check.https && check.recognizedAsOwner)) {
      return reply.code(401).send(refusedPage({ request, ...check }));
    }
    setSession(request, reply);
    return reply.send(signedInPage());
  });
}
