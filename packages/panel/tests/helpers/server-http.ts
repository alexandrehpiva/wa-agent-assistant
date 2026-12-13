/** An HTTP server over the test MongoDB and a fake daemon, driven with `inject`. */
import { createServer } from "node:net";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import { buildServer } from "../../src/http/index.js";
import { buildStack, type TestStack } from "./server-actions.js";
import type { TestDatabase } from "./server-mongo.js";

export const OWNER_TOKEN = "owner-token-for-tests-0123456789abcdefghij";
export const AGENT_TOKEN = "agent-token-for-tests-0123456789abcdefghij";

export interface TestServer extends TestStack {
  app: FastifyInstance;
  port: number;
  origin: string;
  /** Cookie header of a logged-in owner. */
  ownerCookie: string;
  /** Request as the owner (cookie and same Origin on writes). */
  asOwner(options: InjectOptions): Promise<LightMyRequestResponse>;
  /** Request as the agent (bearer). */
  asAgent(options: InjectOptions): Promise<LightMyRequestResponse>;
  /** Request with a plain Host and no credential. */
  anonymous(options: InjectOptions): Promise<LightMyRequestResponse>;
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

export async function buildTestServer(
  database: TestDatabase,
  options: {
    webRoot?: string | null;
    heartbeatMs?: number;
    logStream?: NodeJS.WritableStream;
    remoteHosts?: string[];
    tailnetOwnerLogins?: string[];
  } = {},
): Promise<TestServer> {
  const stack = await buildStack(database);
  const port = await freePort();
  const app = await buildServer({
    actions: stack.actions,
    bus: stack.bus,
    ownerToken: OWNER_TOKEN,
    agentToken: AGENT_TOKEN,
    port,
    webRoot: options.webRoot ?? null,
    ...(options.remoteHosts === undefined ? {} : { remoteHosts: options.remoteHosts }),
    ...(options.tailnetOwnerLogins === undefined ? {} : { tailnetOwnerLogins: options.tailnetOwnerLogins }),
    logLevel: options.logStream === undefined ? "silent" : "info",
    ...(options.logStream === undefined ? {} : { logStream: options.logStream }),
    ...(options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs }),
  });
  const origin = `http://127.0.0.1:${port}`;
  const host = `127.0.0.1:${port}`;

  const login = await app.inject({ method: "GET", url: `/auth?token=${OWNER_TOKEN}`, headers: { host } });
  const setCookie = login.cookies[0];
  const ownerCookie = `${setCookie?.name}=${setCookie?.value}`;

  return {
    ...stack,
    app,
    port,
    origin,
    ownerCookie,
    asOwner: (request) =>
      app.inject({ ...request, headers: { host, origin, cookie: ownerCookie, ...request.headers } }),
    asAgent: (request) =>
      app.inject({
        ...request,
        headers: { host, authorization: `Bearer ${AGENT_TOKEN}`, ...request.headers },
      }),
    anonymous: (request) => app.inject({ ...request, headers: { host, ...request.headers } }),
  };
}
