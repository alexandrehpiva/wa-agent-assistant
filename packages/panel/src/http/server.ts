import fastifyCookie from "@fastify/cookie";
import { CHAT_STREAM } from "@wa-agent/contracts";
import Fastify, { type FastifyInstance } from "fastify";
import { APP_CSP } from "./csp.js";
import { registerErrorHandling } from "./errors.js";
import { registerGuards } from "./guards.js";
import { agentRoutes } from "./routes/agent.js";
import { assistantRoutes } from "./routes/assistant.js";
import { authRoutes } from "./routes/auth.js";
import { chatRoutes } from "./routes/chat.js";
import { eventRoutes } from "./routes/events.js";
import { frameRoutes } from "./routes/frame.js";
import { groupRoutes } from "./routes/groups.js";
import { healthRoutes } from "./routes/health.js";
import { organizeRoutes } from "./routes/organize.js";
import { organizeReadRoutes } from "./routes/organize-reads.js";
import { proposalRoutes } from "./routes/proposals.js";
import { pushRoutes } from "./routes/push.js";
import { settingsRoutes } from "./routes/settings.js";
import { DEFAULT_HEARTBEAT_MS, streamRoutes } from "./routes/stream.js";
import { subjectRoutes } from "./routes/subjects.js";
import { viewRoutes } from "./routes/views.js";
import { type HttpDeps, LOOPBACK_HOST } from "./types.js";
import { registerWeb } from "./web.js";

export type { HttpDeps } from "./types.js";

const BODY_LIMIT_BYTES = 4 * 1024 * 1024;

/** The query string can carry the owner token (`/auth?token=`): logs keep the path only. */
function pathOnly(url: string | undefined): string {
  return (url ?? "").split("?")[0] ?? "";
}

function loggerOptions(level: string, stream: NodeJS.WritableStream | undefined): false | object {
  if (level === "silent") return false;
  return {
    level,
    ...(stream === undefined ? {} : { stream }),
    serializers: {
      req: (request: { method?: string; url?: string }) => ({
        method: request.method,
        url: pathOnly(request.url),
      }),
      res: (reply: { statusCode?: number }) => ({ statusCode: reply.statusCode }),
      err: (error: Error) => ({ type: error.name, message: error.message }),
    },
  };
}

/** Builds the server without listening, so tests can drive it in process. */
export async function buildServer(deps: HttpDeps): Promise<FastifyInstance> {
  const app = Fastify({
    logger: loggerOptions(deps.logLevel, deps.logStream),
    bodyLimit: BODY_LIMIT_BYTES,
    forceCloseConnections: true,
  });
  await app.register(fastifyCookie);
  // A file upload is read from the raw request by the route, as a stream: the framework must not buffer or parse it.
  app.addContentTypeParser("multipart/form-data", (_request, _payload, done) => done(null));
  registerErrorHandling(app);
  registerGuards(app, deps);

  app.addHook("onSend", async (request, reply, payload) => {
    if (request.url.startsWith("/api/") && !reply.hasHeader("cache-control"))
      reply.header("cache-control", "no-store");
    // A response that brings its own policy (the view frame's, a file's sealed one) keeps it.
    if (!reply.hasHeader("content-security-policy")) reply.header("content-security-policy", APP_CSP);
    if (!reply.hasHeader("x-content-type-options")) reply.header("x-content-type-options", "nosniff");
    if (!reply.hasHeader("referrer-policy")) reply.header("referrer-policy", "no-referrer");
    if (!reply.hasHeader("x-frame-options")) reply.header("x-frame-options", "DENY");
    return payload;
  });

  healthRoutes(app, deps.actions);
  const tailnet = { remoteHosts: deps.remoteHosts ?? [], ownerLogins: deps.tailnetOwnerLogins ?? [] };
  authRoutes(app, deps.ownerToken, tailnet);
  subjectRoutes(app, deps.actions);
  groupRoutes(app, deps.actions);
  organizeRoutes(app, deps.actions);
  organizeReadRoutes(app, deps.actions);
  proposalRoutes(app, deps.actions);
  eventRoutes(app, deps.actions);
  assistantRoutes(app, deps.actions);
  agentRoutes(app, deps.actions);
  viewRoutes(app, deps.actions);
  frameRoutes(app, deps.actions);
  settingsRoutes(app, deps.actions);
  chatRoutes(app, deps.chat.actions);
  pushRoutes(app, deps.push);
  streamRoutes(app, {
    bus: deps.bus,
    relay: deps.chat.relay,
    timers: deps.timers,
    heartbeatMs: deps.heartbeatMs ?? DEFAULT_HEARTBEAT_MS,
    ceilingBytes: deps.sseCeilingBytes ?? CHAT_STREAM.pendingCeilingBytes,
  });
  await registerWeb(app, deps.webRoot, { tailnet, ownerToken: deps.ownerToken });
  return app;
}

/** Listens on the loopback interface only. */
export async function listenLoopback(app: FastifyInstance, port: number): Promise<void> {
  await app.listen({ host: LOOPBACK_HOST, port });
}
