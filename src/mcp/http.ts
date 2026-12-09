/**
 * Local Streamable HTTP transport: listens on 127.0.0.1 only, rejects non-local Host/Origin
 * (DNS rebinding protection) and, if there is a token, requires `Authorization: Bearer <token>`.
 */
import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import {
  createMcpHandler,
  hostHeaderValidationResponse,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  type McpServerFactory,
  originValidationResponse,
} from "@modelcontextprotocol/server";

export const MCP_HTTP_PATH = "/mcp";
export const DEFAULT_MCP_PORT = 8765;
export const LOOPBACK_HOST = "127.0.0.1";

function tokensMatch(expected: string, received: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(received);
  return a.length === b.length && timingSafeEqual(a, b);
}

function jsonError(status: number, message: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

export interface HttpHandlerOptions {
  /** Required Bearer token; without a token, any local client is accepted. */
  token?: string;
}

/** Handler web-standard (`Request` -> `Response`) with the defenses in front of the SDK. */
export function createGuardedFetch(factory: McpServerFactory, options: HttpHandlerOptions = {}) {
  const handler = createMcpHandler(factory, { legacy: "stateless" });
  const fetch = async (request: Request): Promise<Response> => {
    const rejected =
      hostHeaderValidationResponse(request, localhostAllowedHostnames()) ??
      originValidationResponse(request, localhostAllowedOrigins());
    if (rejected) return rejected;
    if (new URL(request.url).pathname !== MCP_HTTP_PATH)
      return jsonError(404, `Not found: use ${MCP_HTTP_PATH}`);
    if (options.token) {
      const header = request.headers.get("authorization") ?? "";
      const received = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
      if (!tokensMatch(options.token, received)) {
        return jsonError(401, "Missing or invalid bearer token", {
          "www-authenticate": 'Bearer realm="wa-mcp"',
        });
      }
    }
    return handler.fetch(request);
  };
  return { fetch, close: () => handler.close() };
}

function toWebRequest(req: IncomingMessage, port: number): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  const method = req.method ?? "GET";
  const hasBody = method !== "GET" && method !== "HEAD";
  const url = `http://${req.headers.host ?? `${LOOPBACK_HOST}:${port}`}${req.url ?? "/"}`;
  return new Request(url, {
    method,
    headers,
    ...(hasBody ? { body: Readable.toWeb(req) as ReadableStream, duplex: "half" } : {}),
  } as RequestInit);
}

async function sendWebResponse(res: ServerResponse, response: Response): Promise<void> {
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (!response.body) {
    res.end();
    return;
  }
  const reader = response.body.getReader();
  res.on("close", () => void reader.cancel().catch(() => undefined));
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    res.write(value);
  }
  res.end();
}

export interface RunningHttpServer {
  url: string;
  port: number;
  server: Server;
  close: () => Promise<void>;
}

/** Starts the HTTP server on 127.0.0.1. `port: 0` picks a free port. */
export async function startHttpServer(
  factory: McpServerFactory,
  options: HttpHandlerOptions & { port?: number } = {},
): Promise<RunningHttpServer> {
  const guarded = createGuardedFetch(factory, options);
  const server = createServer((req, res) => {
    void (async () => {
      try {
        const address = server.address() as AddressInfo | null;
        await sendWebResponse(res, await guarded.fetch(toWebRequest(req, address?.port ?? 0)));
      } catch {
        if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Internal error" }));
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? DEFAULT_MCP_PORT, LOOPBACK_HOST, () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://${LOOPBACK_HOST}:${port}${MCP_HTTP_PATH}`,
    port,
    server,
    close: async () => {
      await guarded.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
