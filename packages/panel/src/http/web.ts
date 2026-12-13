import { existsSync } from "node:fs";
import { join } from "node:path";
import fastifyStatic from "@fastify/static";
import type { FastifyInstance } from "fastify";
import { safeEqual, sessionCookieValue } from "./credentials.js";
import { sendError } from "./errors.js";
import { checkTailnetOwner, type TailnetLoginPolicy } from "./tailnet-login.js";
import { cookieLostPage, TAILNET_RETRY_QUERY } from "./tailnet-pages.js";
import { SESSION_COOKIE } from "./types.js";

const API_PREFIXES = ["/api/", "/auth", "/views/"];

function isServerPath(url: string): boolean {
  const path = url.split("?")[0] ?? "";
  return API_PREFIXES.some((prefix) => path === prefix.replace(/\/$/, "") || path.startsWith(prefix));
}

/** Serves the built UI. Unknown paths outside the server's own prefixes get the SPA entry point. */
export async function registerWeb(
  app: FastifyInstance,
  webRoot: string | null,
  login: { tailnet: TailnetLoginPolicy; ownerToken: string },
): Promise<void> {
  const expectedCookie = sessionCookieValue(login.ownerToken);
  // Someone opening the entry page on a remote host, vouched for by Tailscale and without a valid session,
  // is sent to the identity sign-in (ADR 0005). That sign-in comes back with a marker in the query; if the
  // session is still missing then, the browser did not keep the cookie, and a page says so instead of a loop.
  app.addHook("onRequest", async (request, reply) => {
    const [path, query] = request.url.split("?");
    if (request.method !== "GET" || (path !== "/" && path !== "/index.html")) return;
    const cookie = request.cookies[SESSION_COOKIE];
    if (cookie !== undefined && safeEqual(cookie, expectedCookie)) return;
    const check = checkTailnetOwner(request, login.tailnet);
    if (!(check.hostAllowed && check.https && check.recognizedAsOwner)) return;
    reply.header("cache-control", "no-store");
    if (query?.split("&").includes(TAILNET_RETRY_QUERY)) {
      return reply
        .code(200)
        .type("text/html; charset=utf-8")
        .send(cookieLostPage({ request, ...check }));
    }
    return reply.redirect("/auth/tailnet", 303);
  });
  const indexFile = webRoot === null ? null : join(webRoot, "index.html");
  const hasUi = webRoot !== null && indexFile !== null && existsSync(indexFile);
  if (hasUi) await app.register(fastifyStatic, { root: webRoot, index: "index.html", dotfiles: "deny" });

  app.setNotFoundHandler((request, reply) => {
    if (hasUi && request.method === "GET" && !isServerPath(request.url)) return reply.sendFile("index.html");
    return sendError(reply, "not_found", "Not found");
  });
}
