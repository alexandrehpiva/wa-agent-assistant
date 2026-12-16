/**
 * Daemon HTTP server over a unix socket (the socket's 0600 permission is the authentication).
 *  POST /rpc/<method>  { input }  -> { ok: true, data } | { ok: false, error }
 *  GET  /stream/<name>   (long-lived stream of a module, for example the chat events)
 *  GET  /health
 *  POST /admin/reload-config
 *  POST /admin/shutdown
 * Header `x-wa-actor: cli|mcp|assistant` identifies the caller; absent = `mcp` (the least privileged).
 * `assistant` only counts with the `x-wa-run-token` of an active run; without a valid token it is `POLICY_DENIED`.
 * Routes of the assistant modules (`AssistantModuleDescriptor`) live in a second table, with an explicit actor
 * rule per route; `/admin/<name>` of modules requires the `cli` actor. No CORS. Body limited to 1 MB.
 */
import { statSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import {
  GATE_CHANNEL_HEADER,
  GATE_CHANNEL_WHATSAPP,
  runWithGateCode,
} from "../agent/human-gate/terminal-code.js";
import type {
  AssistantModuleDescriptor,
  HumanGate,
  ModuleAdminRoute,
  ModuleBlobRoute,
  ModuleRpcRoute,
  ModuleStreamRoute,
  ModuleStreamSink,
  RunTokenVerifier,
} from "../core/agent-ports.js";
import { WA_API_METHODS, type WaApiMethod } from "../core/api.js";
import { type ActorKind, type ErrorCode, WaError } from "../core/types.js";
import { runWithActor } from "../service/actor-context.js";
import { type Logger, noopLogger, type RpcTarget } from "../service/ports.js";
import { rpcRoutes } from "../service/routes.js";
import { parseInput, parseWithSchema } from "../service/schemas.js";
import { VERSION } from "../service/version.js";

/**
 * When this process started and from which build (file and mtime of this module at load time). `wa doctor`
 * compares it with the current file to flag a daemon running a build older than `dist/`.
 */
const PROCESS_STARTED_AT = Date.now() - Math.round(process.uptime() * 1000);
const BUILD_FILE = fileURLToPath(import.meta.url);
const BUILD_MTIME_MS = (() => {
  try {
    return Math.floor(statSync(BUILD_FILE).mtimeMs);
  } catch {
    return null;
  }
})();

/** Header with the caller's actor. */
export const ACTOR_HEADER = "x-wa-actor";
/** Header with the run token (only for the `assistant` actor). */
export const RUN_TOKEN_HEADER = "x-wa-run-token";

export const MAX_BODY_BYTES = 1024 * 1024;
/** Above this, instead of continuing to drain the body, the connection is dropped. */
const MAX_DRAIN_BYTES = 16 * 1024 * 1024;

export const HTTP_STATUS_BY_CODE: Record<ErrorCode, number> = {
  INVALID_INPUT: 400,
  POLICY_DENIED: 403,
  NOT_FOUND: 404,
  AMBIGUOUS_CHAT: 409,
  RATE_LIMITED: 429,
  NOT_CONNECTED: 503,
  LOGGED_OUT: 503,
  UNSUPPORTED: 501,
  DRIVER_ERROR: 502,
  INTERNAL: 500,
};

/**
 * Core methods that return text written by third parties (messages, names, previews, descriptions, media).
 * When the `assistant` actor calls them, the server notifies `onAssistantUntrustedRead`: the run's taint does not
 * depend on the `claude` stream showing the `tool_use`.
 */
export const UNTRUSTED_READ_METHODS: ReadonlySet<string> = new Set<WaApiMethod>([
  "listChats",
  "getChat",
  "listMessages",
  "getMessageContext",
  "searchMessages",
  "searchContacts",
  "getContact",
  "listGroups",
  "getGroupInfo",
  "getNewMessages",
  "waitForMessages",
  "downloadMedia",
  "listDrafts",
]);

/** A stream client that is this far behind (bytes waiting to be written) is cut: it resumes by itself. */
export const STREAM_BACKLOG_LIMIT_BYTES = 4 * 1024 * 1024;

export interface DaemonServerOptions {
  /** Heartbeat interval of long calls (default 15 s; tests use a short value). */
  heartbeatMs?: number;
  api: RpcTarget;
  socketPath: string;
  /**
   * Reloads config.json; returns a summary for the caller. Receives the declared actor: the escalation gate
   * (dialog) shows who asked.
   */
  reloadConfig?: (claimedActor: ActorKind) => Promise<unknown>;
  /** Human gate of `POST /admin/shutdown` (action `admin.shutdown`). Absent = no dialog. */
  humanGate?: Pick<HumanGate, "require">;
  /** Asks the process owner to stop the daemon (`POST /admin/shutdown`). */
  shutdown?: () => void;
  /** Validates the run token of the `assistant` actor. Without a verifier, `assistant` is always refused. */
  runTokens?: RunTokenVerifier;
  /** Called when the `assistant` actor reads third-party data through a core route (server-side taint). */
  onAssistantUntrustedRead?: (runId: string, method: string) => void;
  /** Assistant modules whose routes go in the second table. */
  modules?: readonly AssistantModuleDescriptor[];
  logger?: Logger;
}

export interface DaemonServer {
  listen(): Promise<void>;
  close(): Promise<void>;
}

interface ErrorEnvelope {
  ok: false;
  error: { code: ErrorCode; message: string; details?: Record<string, unknown> };
}

/** Heartbeat interval of a long call: a blank space every 15 s keeps the connection alive. */
export const HEARTBEAT_INTERVAL_MS = 15_000;

/**
 * Long call (for example, the approval request that waits for the owner): after the first interval the server
 * answers 200 with `Transfer-Encoding: chunked` and writes a space every interval (JSON ignores whitespace before
 * the value); the client restarts its inactivity deadline on every frame. The final envelope goes at the end of
 * the body.
 */
function startHeartbeat(res: ServerResponse, everyMs: number): { stop(): void } {
  const timer = setInterval(() => {
    if (res.writableEnded || res.destroyed) return;
    if (!res.headersSent) {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    }
    res.write(" ");
  }, everyMs);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  if (res.headersSent) {
    // The heartbeat already started: the status is 200 and the envelope (ok or error) closes the body.
    res.end(text);
    return;
  }
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
  });
  res.end(text);
}

function sendError(res: ServerResponse, error: WaError, status = HTTP_STATUS_BY_CODE[error.code]): void {
  const envelope: ErrorEnvelope = {
    ok: false,
    error: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) },
  };
  send(res, status, envelope);
}

/**
 * The body of a streamed request, read with `data` events and backpressure (pause while nobody asks for more). Unlike
 * iterating the request itself, giving up on it does not destroy the connection: `discard()` then reads the rest and
 * throws it away, so a client that is still sending can finish and read the answer (a socket closed on unread data can
 * reset the connection and lose the answer). A body that keeps coming past `MAX_DISCARD_BYTES` is cut.
 */
const MAX_DISCARD_BYTES = 80 * 1024 * 1024;
function streamedBody(req: IncomingMessage): { iterable: AsyncIterable<Uint8Array>; discard(): void } {
  const queue: Buffer[] = [];
  let ended = false;
  let failure: Error | null = null;
  let discarding = false;
  let discarded = 0;
  let wake: (() => void) | null = null;
  let attached = false;
  const notify = (): void => {
    const w = wake;
    wake = null;
    w?.();
  };
  const attach = (): void => {
    if (attached) return;
    attached = true;
    req.on("data", (chunk: Buffer) => {
      if (discarding) {
        discarded += chunk.length;
        if (discarded > MAX_DISCARD_BYTES) req.destroy();
        return;
      }
      queue.push(chunk);
      req.pause();
      notify();
    });
    req.on("end", () => {
      ended = true;
      notify();
    });
    req.on("error", (error) => {
      failure = error;
      notify();
    });
    req.on("close", () => {
      ended = true;
      notify();
    });
  };
  return {
    iterable: {
      [Symbol.asyncIterator]: () => {
        attach();
        return {
          async next(): Promise<IteratorResult<Uint8Array>> {
            for (;;) {
              const chunk = queue.shift();
              if (chunk !== undefined) return { value: chunk, done: false };
              if (failure !== null) throw failure;
              if (ended) return { value: undefined, done: true };
              req.resume();
              await new Promise<void>((resolve) => {
                wake = resolve;
              });
            }
          },
          // Giving up on the body leaves the request alone: `discard()` decides what happens to the rest.
          async return(): Promise<IteratorResult<Uint8Array>> {
            return { value: undefined, done: true };
          },
        };
      },
    },
    discard(): void {
      attach();
      discarding = true;
      queue.length = 0;
      req.resume();
    },
  };
}

/** Reads the body respecting the limit; exceeded = `null` (the remaining body is discarded). */
function readBody(req: IncomingMessage): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"] ?? 0);
    let tooBig = declared > MAX_BODY_BYTES;
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_DRAIN_BYTES) {
        req.destroy();
        return;
      }
      if (total > MAX_BODY_BYTES) tooBig = true;
      if (!tooBig) chunks.push(chunk);
    });
    req.on("end", () => resolve(tooBig ? null : Buffer.concat(chunks)));
    req.on("error", reject);
    req.on("close", () => resolve(null));
  });
}

interface CallerIdentity {
  actor: ActorKind;
  runId: string | null;
  notifyToken?: string;
}

/** Header of a delegation's notice token (`session` actor). */
export const NOTIFY_TOKEN_REQUEST_HEADER = "x-wa-notify-token";

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const header = req.headers[name];
  return Array.isArray(header) ? header[0] : header;
}

/**
 * Actor from the header: absent = `mcp` (least privilege); an unknown value is an error. `assistant` requires the
 * token of an active run; without it (or with an invalid token) the call is refused, never silently downgraded.
 */
function identify(req: IncomingMessage, verifier: RunTokenVerifier | undefined): CallerIdentity {
  const value = headerValue(req, ACTOR_HEADER);
  if (value === undefined || value === "") return { actor: "mcp", runId: null };
  if (value === "cli" || value === "mcp") return { actor: value, runId: null };
  if (value === "assistant") {
    const token = headerValue(req, RUN_TOKEN_HEADER) ?? "";
    const runId = verifier?.verify(token) ?? null;
    if (runId === null) {
      throw new WaError(
        "POLICY_DENIED",
        `Actor "assistant" requires a valid ${RUN_TOKEN_HEADER} of an active run.`,
        { reason: "invalid_run_token" },
      );
    }
    return { actor: "assistant", runId };
  }
  if (value === "session") {
    const token = headerValue(req, NOTIFY_TOKEN_REQUEST_HEADER) ?? "";
    if (token === "") {
      throw new WaError("POLICY_DENIED", `Actor "session" requires a ${NOTIFY_TOKEN_REQUEST_HEADER}.`, {
        reason: "invalid_notify_token",
      });
    }
    return { actor: "session", runId: null, notifyToken: token };
  }
  throw new WaError(
    "INVALID_INPUT",
    `Header ${ACTOR_HEADER} must be "cli", "mcp", "assistant" or "session".`,
  );
}

/** The assistant never administers the daemon (reload and stop belong to the owner). */
function denyAssistant(actor: ActorKind, path: string): void {
  if (actor !== "assistant" && actor !== "session") return;
  throw new WaError("POLICY_DENIED", `${path} is not available to the "${actor}" actor.`, {
    reason: "actor_not_allowed",
  });
}

function isMethod(name: string): name is WaApiMethod {
  return (WA_API_METHODS as readonly string[]).includes(name);
}

export function createDaemonServer(options: DaemonServerOptions): DaemonServer {
  const log = options.logger ?? noopLogger;
  const { api } = options;

  // Second route table (assistant modules). A repeated name, or one equal to a `WaApi` method, is a composition error.
  const moduleRoutes = new Map<string, ModuleRpcRoute>();
  const adminRoutes = new Map<string, ModuleAdminRoute>();
  const streamRoutes = new Map<string, ModuleStreamRoute>();
  const blobRoutes = new Map<string, ModuleBlobRoute>();
  for (const module of options.modules ?? []) {
    for (const [name, route] of Object.entries(module.rpcRoutes)) {
      if (isMethod(name) || moduleRoutes.has(name)) {
        throw new WaError("INTERNAL", `Module "${module.name}" declares a duplicate RPC route "${name}".`);
      }
      moduleRoutes.set(name, route);
    }
    for (const [name, route] of Object.entries(module.streamRoutes ?? {})) {
      if (streamRoutes.has(name)) {
        throw new WaError("INTERNAL", `Module "${module.name}" declares a duplicate stream route "${name}".`);
      }
      streamRoutes.set(name, route);
    }
    for (const [name, route] of Object.entries(module.blobRoutes ?? {})) {
      if (blobRoutes.has(name) || streamRoutes.has(name)) {
        throw new WaError("INTERNAL", `Module "${module.name}" declares a duplicate stream route "${name}".`);
      }
      blobRoutes.set(name, route);
    }
    for (const [name, route] of Object.entries(module.adminRoutes ?? {})) {
      if (adminRoutes.has(name) || name === "reload-config" || name === "shutdown") {
        throw new WaError("INTERNAL", `Module "${module.name}" declares a duplicate admin route "${name}".`);
      }
      adminRoutes.set(name, route);
    }
  }

  async function handleRpc(method: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const moduleRoute = isMethod(method) ? undefined : moduleRoutes.get(method);
    if (!isMethod(method) && !moduleRoute) {
      throw new WaError(
        "NOT_FOUND",
        `Unknown RPC method "${method}". Known methods: ${[...WA_API_METHODS, ...moduleRoutes.keys()].join(", ")}.`,
      );
    }
    const { actor, runId, notifyToken } = identify(req, options.runTokens);
    if (actor === "session" && !moduleRoute) {
      throw new WaError("POLICY_DENIED", `RPC method "${method}" is not available to the "session" actor.`, {
        reason: "actor_not_allowed",
        method,
      });
    }
    if (moduleRoute && !moduleRoute.actors.includes(actor)) {
      throw new WaError("POLICY_DENIED", `RPC method "${method}" is not available to the "${actor}" actor.`, {
        reason: "actor_not_allowed",
        method,
      });
    }
    if (actor === "assistant" && runId !== null && !moduleRoute && UNTRUSTED_READ_METHODS.has(method)) {
      try {
        options.onAssistantUntrustedRead?.(runId, method);
      } catch (error) {
        log.warn({ err: error instanceof Error ? error.message : String(error) }, "taint hook failed");
      }
    }
    const body = await readBody(req);
    if (body === null) {
      res.setHeader("connection", "close");
      sendError(
        res,
        new WaError("INVALID_INPUT", `Request body is larger than ${MAX_BODY_BYTES} bytes.`, {
          limitBytes: MAX_BODY_BYTES,
        }),
        413,
      );
      return;
    }
    let parsed: unknown = {};
    if (body.length > 0) {
      try {
        parsed = JSON.parse(body.toString("utf8"));
      } catch {
        throw new WaError("INVALID_INPUT", 'Request body is not valid JSON. Expected {"input": {...}}.');
      }
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new WaError("INVALID_INPUT", 'Request body must be a JSON object like {"input": {...}}.');
    }
    const rawInput = (parsed as { input?: unknown }).input;
    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });
    const invoke = async (): Promise<unknown> => {
      if (moduleRoute) {
        const input = parseWithSchema(method, moduleRoute.schema, rawInput);
        return runWithActor(
          actor,
          () =>
            moduleRoute.call(input, {
              signal: controller.signal,
              actor,
              runId,
              ...(notifyToken ? { notifyToken } : {}),
            }),
          runId,
        );
      }
      const input = parseInput(method as WaApiMethod, rawInput);
      return runWithActor(
        actor,
        () => rpcRoutes[method as WaApiMethod].call(api, input, { signal: controller.signal }),
        runId,
        controller.signal,
      );
    };
    const heartbeat = startHeartbeat(res, options.heartbeatMs ?? HEARTBEAT_INTERVAL_MS);
    let data: unknown;
    try {
      data = await invoke();
    } catch (error) {
      heartbeat.stop();
      if (res.headersSent && error instanceof WaError) {
        sendError(res, error);
        return;
      }
      throw error;
    }
    heartbeat.stop();
    send(res, 200, { ok: true, data: data ?? null });
  }

  /**
   * `GET /stream/<name>`: the route validates and opens (a refusal is the error envelope, since nothing was sent yet),
   * then the 200 headers go out at once, before the first line, and the route writes until the client closes. A client
   * that falls too far behind is cut instead of letting the daemon hold its backlog.
   */
  async function handleStream(
    route: ModuleStreamRoute,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const { actor, runId } = identify(req, options.runTokens);
    if (!route.actors.includes(actor)) {
      throw new WaError("POLICY_DENIED", `${url.pathname} is not available to the "${actor}" actor.`, {
        reason: "actor_not_allowed",
      });
    }
    const stream = await route.open({ query: url.searchParams, actor, runId });
    const controller = new AbortController();
    res.on("close", () => controller.abort());
    res.writeHead(200, {
      "content-type": stream.contentType,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    res.flushHeaders();
    const sink: ModuleStreamSink = {
      write: (chunk) => {
        if (res.destroyed || res.writableEnded) return false;
        res.write(chunk);
        if (res.writableLength > STREAM_BACKLOG_LIMIT_BYTES) {
          res.destroy();
          return false;
        }
        return true;
      },
    };
    try {
      await stream.run(sink, controller.signal);
    } catch (error) {
      log.error(
        { err: error instanceof Error ? error.message : String(error), path: url.pathname },
        "stream failed",
      );
      res.destroy();
      return;
    }
    if (!res.writableEnded) res.end();
  }

  /**
   * `PUT /stream/<name>` (body streamed to the route, answer in the usual envelope) and `GET /stream/<name>/<id>` (bytes
   * streamed back). After a refusal that came before the body was read, the rest of the body is
   * discarded (up to a cap) so the client can finish sending and read the answer.
   */
  async function handleBlob(
    route: ModuleBlobRoute,
    id: string | null,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const { actor, runId } = identify(req, options.runTokens);
    if (!route.actors.includes(actor)) {
      throw new WaError("POLICY_DENIED", `${url.pathname} is not available to the "${actor}" actor.`, {
        reason: "actor_not_allowed",
      });
    }
    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });
    const body = streamedBody(req);
    const request = {
      query: url.searchParams,
      id,
      range: headerValue(req, "range") ?? null,
      body: body.iterable,
      actor,
      runId,
      signal: controller.signal,
    };
    if (req.method === "PUT") {
      if (!route.put || id !== null)
        throw new WaError("INVALID_INPUT", `Use PUT /stream/${url.pathname.split("/")[2]}.`);
      let data: unknown;
      try {
        data = await runWithActor(actor, () => (route.put as NonNullable<typeof route.put>)(request), runId);
      } catch (error) {
        if (!req.complete) body.discard();
        throw error;
      }
      send(res, 200, { ok: true, data: data ?? null });
      return;
    }
    if (!route.get || id === null) throw new WaError("INVALID_INPUT", `Use GET ${url.pathname}.`);
    const answer = await runWithActor(
      actor,
      () => (route.get as NonNullable<typeof route.get>)(request),
      runId,
    );
    res.writeHead(answer.status, { ...answer.headers });
    if (answer.body === null) {
      res.end();
      return;
    }
    try {
      for await (const chunk of answer.body) {
        if (res.destroyed) break;
        if (!res.write(chunk)) await new Promise<void>((resolve) => res.once("drain", resolve));
      }
    } catch (error) {
      log.error(
        { err: error instanceof Error ? error.message : String(error), path: url.pathname },
        "blob stream failed",
      );
      res.destroy();
      return;
    }
    if (!res.writableEnded) res.end();
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // The authenticator code typed in the terminal counts only for this call (async context, never logged).
    const header = req.headers["x-wa-gate-code"];
    const typed = typeof header === "string" && header.length <= 16 ? header : null;
    // A CLI without a terminal asks for the WhatsApp channel; it is only a channel request, the gate decides the rest.
    const noTerminal = req.headers[GATE_CHANNEL_HEADER] === GATE_CHANNEL_WHATSAPP;
    return runWithGateCode(typed, () => handleRequest(req, res), { noTerminal });
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://daemon");
    if (url.pathname === "/health") {
      if (req.method !== "GET") throw new WaError("INVALID_INPUT", "Use GET /health.");
      const status = await api.status();
      send(res, 200, {
        ok: true,
        version: VERSION,
        state: status.state,
        pid: process.pid,
        startedAt: PROCESS_STARTED_AT,
        buildFile: BUILD_FILE,
        buildMtimeMs: BUILD_MTIME_MS,
      });
      return;
    }
    if (url.pathname === "/admin/reload-config") {
      if (req.method !== "POST") throw new WaError("INVALID_INPUT", "Use POST /admin/reload-config.");
      const { actor } = identify(req, options.runTokens);
      denyAssistant(actor, url.pathname);
      if (!options.reloadConfig) throw new WaError("UNSUPPORTED", "Config reload is not available.");
      send(res, 200, { ok: true, data: (await options.reloadConfig(actor)) ?? null });
      return;
    }
    if (url.pathname === "/admin/shutdown") {
      if (req.method !== "POST") throw new WaError("INVALID_INPUT", "Use POST /admin/shutdown.");
      const { actor } = identify(req, options.runTokens);
      denyAssistant(actor, url.pathname);
      if (!options.shutdown) throw new WaError("UNSUPPORTED", "Remote shutdown is not available.");
      await options.humanGate?.require("admin.shutdown", { operation: "stop the wa daemon" }, actor);
      send(res, 200, { ok: true, data: null });
      res.once("finish", () => setImmediate(() => options.shutdown?.()));
      return;
    }
    const adminMatch = /^\/admin\/([a-z0-9-]+)$/.exec(url.pathname);
    const adminRoute = adminMatch?.[1] ? adminRoutes.get(adminMatch[1]) : undefined;
    if (adminRoute) {
      if (req.method !== "POST") throw new WaError("INVALID_INPUT", `Use POST ${url.pathname}.`);
      const { actor, runId } = identify(req, options.runTokens);
      if (actor !== "cli") {
        throw new WaError("POLICY_DENIED", `${url.pathname} is available to the "cli" actor only.`, {
          reason: "actor_not_allowed",
        });
      }
      const data = await runWithActor(actor, () => adminRoute.call({ actor, runId }), runId);
      send(res, 200, { ok: true, data: data ?? null });
      return;
    }
    const blobMatch = /^\/stream\/([a-z0-9-]+)(?:\/([^/]+))?$/.exec(url.pathname);
    const blobRoute = blobMatch?.[1] ? blobRoutes.get(blobMatch[1]) : undefined;
    if (blobRoute) {
      if (req.method !== "PUT" && req.method !== "GET") {
        throw new WaError("INVALID_INPUT", `Use PUT or GET on ${url.pathname}.`);
      }
      let id: string | null = null;
      try {
        id = blobMatch?.[2] ? decodeURIComponent(blobMatch[2]) : null;
      } catch {
        throw new WaError("INVALID_INPUT", "The id in the path is not valid.");
      }
      await handleBlob(blobRoute, id, url, req, res);
      return;
    }
    const streamMatch = /^\/stream\/([a-z0-9-]+)$/.exec(url.pathname);
    const streamRoute = streamMatch?.[1] ? streamRoutes.get(streamMatch[1]) : undefined;
    if (streamRoute) {
      if (req.method !== "GET") throw new WaError("INVALID_INPUT", `Use GET ${url.pathname}.`);
      await handleStream(streamRoute, url, req, res);
      return;
    }
    const match = /^\/rpc\/([A-Za-z0-9_]+)$/.exec(url.pathname);
    if (match?.[1]) {
      if (req.method !== "POST") throw new WaError("INVALID_INPUT", `Use POST /rpc/${match[1]}.`);
      await handleRpc(match[1], req, res);
      return;
    }
    throw new WaError("NOT_FOUND", `No route for ${req.method} ${url.pathname}.`);
  }

  const server: Server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (error instanceof WaError) {
        sendError(res, error);
        return;
      }
      log.error(
        { err: error instanceof Error ? error.message : String(error), path: req.url },
        "unhandled request error",
      );
      sendError(res, new WaError("INTERNAL", "Internal error. See daemon.log."));
    });
  });
  server.requestTimeout = 0; // long-poll can hold the request for up to 55 s
  server.headersTimeout = 10_000;

  return {
    listen: () =>
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(options.socketPath, () => {
          server.off("error", reject);
          chmod(options.socketPath, 0o600).then(() => resolve(), reject);
        });
      }),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
