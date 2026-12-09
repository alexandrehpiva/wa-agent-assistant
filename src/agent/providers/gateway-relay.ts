/**
 * Local relay of the daemon between the child `claude` and a model gateway (9router, local or remote).
 *
 * Why it exists: the 9router key is long-lived and good for everything; the child must not have it in its environment
 * (its Bash inherits the environment). The child only receives this relay's `ANTHROPIC_BASE_URL`, on loopback, and a
 * random token that is valid for the run only and dies on `close`. The relay swaps the token for the real key and
 * forwards the request to the gateway, streaming, without reading or storing the body. Only `POST /v1/messages...`
 * passes (the only route Claude Code requires from a gateway).
 *
 * It also records the gateway's HTTP status on each request: a 429, 401/403 or 5xx becomes the run's structured failure
 * (`usage_limit`, `not_logged_in`, `backend_unavailable`), without looking at the error text.
 */
import { randomBytes } from "node:crypto";
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import type { ProviderFailure } from "../../core/model-provider.js";

/** How long the gateway may stay silent on a request (`claude` has its own clock; this only avoids a hanging socket). */
export const RELAY_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

const HOP_BY_HOP = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-authorization",
  "proxy-authenticate",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "authorization",
  "x-api-key",
]);

export interface RelayUpstream {
  /** Gateway base, without `/v1` (`claude` appends `/v1/messages`). Already validated by the schema. */
  baseUrl: string;
  /** Gateway key, read once per run. */
  apiKey: string;
}

/** Relay session for one run. */
export interface RelaySession {
  /** `ANTHROPIC_BASE_URL` value for the child. */
  readonly url: string;
  /** `ANTHROPIC_AUTH_TOKEN` value for the child (valid only on this relay and in this run). */
  readonly token: string;
  /** Failure seen at the gateway (the last non-success HTTP status), or `null`. */
  failure(): ProviderFailure | null;
  close(): void;
}

interface SessionState {
  upstream: RelayUpstream;
  lastFailure: ProviderFailure | null;
}

/** `Retry-After` in seconds or as an HTTP date → epoch seconds. */
export function retryAfterEpochSec(header: string | undefined, nowMs: number): number | undefined {
  if (header === undefined || header.trim() === "") return undefined;
  if (/^\d+$/.test(header.trim())) return Math.floor(nowMs / 1000) + Number(header.trim());
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.floor(at / 1000);
}

/** Gateway HTTP status → run failure. `null` for success and for what does not change the queue (400 etc.). */
export function failureOfStatus(
  status: number,
  retryAfter: string | undefined,
  nowMs: number,
): ProviderFailure | null {
  if (status === 429) {
    const resetsAt = retryAfterEpochSec(retryAfter, nowMs);
    return resetsAt === undefined
      ? { failure: "usage_limit" }
      : { failure: "usage_limit", usageLimitResetsAt: resetsAt };
  }
  if (status === 401 || status === 403) return { failure: "not_logged_in" };
  if (status >= 500) return { failure: "backend_unavailable" };
  return null;
}

function bearerOf(headers: IncomingHttpHeaders): string | null {
  const auth = headers.authorization;
  if (typeof auth === "string" && auth.startsWith("Bearer ")) return auth.slice("Bearer ".length).trim();
  const key = headers["x-api-key"];
  return typeof key === "string" ? key.trim() : null;
}

function anthropicError(
  res: ServerResponse,
  status: number,
  type: string,
  message: string,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify({ type: "error", error: { type, message } }));
}

/**
 * 9router statuses that `claude` must not retry: its SDK honors `x-should-retry: false` (without the header it retries
 * 429/5xx with backoff and 401 for about three minutes), and the run fails right away so the queue tries the next entry.
 */
const NO_RETRY_UPSTREAM_STATUSES: ReadonlySet<number> = new Set([401, 403, 429, 529]);

/** Routes forwarded to 9router: only the Messages API (and its token counting). */
const RELAYED_PATHS = new Set(["/v1/messages", "/v1/messages/count_tokens"]);

function isLoopback(address: string | undefined): boolean {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

/**
 * Path to forward (with the query), or `null`. Rejects `..` and encoded dots before normalizing, so a path such as
 * `/v1/messages/../admin` never reaches another 9router route.
 */
export function relayedPath(method: string | undefined, raw: string): string | null {
  if (method !== "POST") return null;
  if (raw.includes("..") || /%2e/i.test(raw) || raw.includes("\\")) return null;
  let url: URL;
  try {
    url = new URL(raw, "http://relay.invalid");
  } catch {
    return null;
  }
  if (url.origin !== "http://relay.invalid" || !RELAYED_PATHS.has(url.pathname)) return null;
  return `${url.pathname}${url.search}`;
}

export class GatewayRelay {
  private server: Server | null = null;
  private starting: Promise<number> | null = null;
  private readonly sessions = new Map<string, SessionState>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Opens a session for a run. The server starts on first use, on 127.0.0.1 only, on a free port. */
  async open(upstream: RelayUpstream): Promise<RelaySession> {
    const port = await this.listen();
    const token = randomBytes(32).toString("base64url");
    const state: SessionState = { upstream, lastFailure: null };
    this.sessions.set(token, state);
    return {
      url: `http://127.0.0.1:${port}`,
      token,
      failure: () => state.lastFailure,
      close: () => {
        this.sessions.delete(token);
      },
    };
  }

  /** How many sessions are open (diagnostics and tests). */
  openSessions(): number {
    return this.sessions.size;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.starting = null;
    this.sessions.clear();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private listen(): Promise<number> {
    if (this.starting) return this.starting;
    this.starting = new Promise<number>((resolve, reject) => {
      const server = createServer((req, res) => this.handle(req, res));
      server.on("error", (error) => {
        // Failed to start: the next session tries again instead of inheriting the rejected promise forever.
        if (this.server === null) this.starting = null;
        reject(error);
      });
      server.listen(0, "127.0.0.1", () => {
        server.unref();
        this.server = server;
        resolve((server.address() as AddressInfo).port);
      });
    });
    return this.starting;
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    // Local calls only, without Origin (browser) and with the relay's own Host.
    const port = (this.server?.address() as AddressInfo | null)?.port ?? 0;
    const host = req.headers.host ?? "";
    if (!isLoopback(req.socket.remoteAddress) || req.headers.origin !== undefined) {
      anthropicError(res, 403, "permission_error", "only local calls without Origin");
      return;
    }
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
      anthropicError(res, 403, "permission_error", "unexpected Host");
      return;
    }
    const token = bearerOf(req.headers);
    const state = token === null ? undefined : this.sessions.get(token);
    if (!state) {
      anthropicError(res, 401, "authentication_error", "invalid run token");
      return;
    }
    const path = relayedPath(req.method, req.url ?? "");
    if (path === null) {
      anthropicError(res, 404, "not_found_error", "only POST /v1/messages is relayed");
      return;
    }
    const base = new URL(state.upstream.baseUrl);
    const target = new URL(`${base.pathname.replace(/\/$/, "")}${path}`, base);
    const headers: Record<string, string | string[]> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined || HOP_BY_HOP.has(name.toLowerCase())) continue;
      headers[name] = value;
    }
    headers.authorization = `Bearer ${state.upstream.apiKey}`;
    const send = target.protocol === "https:" ? httpsRequest : httpRequest;
    const upstream = send(target, { method: "POST", headers }, (up) => {
      const status = up.statusCode ?? 502;
      const retryAfter =
        typeof up.headers["retry-after"] === "string" ? up.headers["retry-after"] : undefined;
      state.lastFailure =
        failureOfStatus(status, retryAfter, this.now()) ?? (status < 400 ? null : state.lastFailure);
      const outHeaders: Record<string, string | string[]> = {};
      for (const [name, value] of Object.entries(up.headers)) {
        if (value === undefined || HOP_BY_HOP.has(name.toLowerCase())) continue;
        outHeaders[name] = value;
      }
      // 9router limit, overload or login problem: `claude` does not retry (the queue moves to the next entry).
      if (NO_RETRY_UPSTREAM_STATUSES.has(status)) outHeaders["x-should-retry"] = "false";
      res.writeHead(status, outHeaders);
      up.pipe(res);
      up.on("error", () => res.destroy());
    });
    upstream.setTimeout(RELAY_IDLE_TIMEOUT_MS, () => upstream.destroy(new Error("gateway idle timeout")));
    upstream.on("error", () => {
      state.lastFailure = { failure: "backend_unavailable" };
      // 9router is down: without a retry in `claude`, the queue moves to the next entry right away.
      if (!res.headersSent)
        anthropicError(res, 502, "api_error", "gateway unreachable", { "x-should-retry": "false" });
      else res.destroy();
    });
    res.on("close", () => {
      if (!res.writableFinished) upstream.destroy();
    });
    req.pipe(upstream);
  }
}
