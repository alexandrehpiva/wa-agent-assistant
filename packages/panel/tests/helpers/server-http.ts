/** An HTTP server over the test MongoDB and a fake daemon, driven with `inject`. */
import { createServer } from "node:net";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import { createChatActions } from "../../src/actions/index.js";
import { createChatRelay, realTimers } from "../../src/chat/index.js";
import type { ChatDaemonPort, ChatRelay } from "../../src/contracts/chat.js";
import { shownNotification } from "../../src/contracts/notifications.js";
import type { PushPort } from "../../src/contracts/push.js";
import { SocketChatClient } from "../../src/daemon/index.js";
import { buildServer } from "../../src/http/index.js";
import { createPushService } from "../../src/push/service.js";
import { createMongoNotificationStore } from "../../src/store/index.js";
import { ManualTimers } from "./chat-manual-timers.js";
import { FakePushTransport, fakeVapidStore, MemoryPushStore, silentLogger } from "./push-fakes.js";
import { buildStack, type TestStack } from "./server-actions.js";
import type { TestDatabase } from "./server-mongo.js";

export const OWNER_TOKEN = "owner-token-for-tests-0123456789abcdefghij";
export const AGENT_TOKEN = "agent-token-for-tests-0123456789abcdefghij";

export interface TestServer extends TestStack {
  app: FastifyInstance;
  /** The relay of the assistant's chat stream and the hand-driven clock it and the SSE heartbeat use. */
  chatRelay: ChatRelay;
  chatTimers: ManualTimers;
  /** Web Push over a fake transport and an in-memory store; its relay hooks are wired as `runServe` does. */
  push: PushPort;
  pushTransport: FakePushTransport;
  pushStore: MemoryPushStore;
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
    /** Socket of the assistant's chat; absent means an assistant that is not there. */
    chatSocketPath?: string;
    /** The assistant's chat client, when a test needs to wrap or replace the real one. */
    chatDaemon?: ChatDaemonPort;
    /** Use the real timers for the SSE heartbeat (the default is the hand-driven clock). */
    realHeartbeat?: boolean;
    sseCeilingBytes?: number;
    relayOptions?: Partial<Parameters<typeof createChatRelay>[0]>;
    /** The push service's clock (epoch ms); the fake assistant's events are dated in November 2023. */
    pushNow?: () => number;
    /** The clock of the chat use cases (the direct notifications are dated and limited by it). */
    notifyNow?: () => number;
  } = {},
): Promise<TestServer> {
  const stack = await buildStack(database);
  const port = await freePort();
  const chatTimers = new ManualTimers();
  const chatDaemon =
    options.chatDaemon ??
    new SocketChatClient({ socketPath: options.chatSocketPath ?? "/tmp/no-chat-assistant/daemon.sock" });
  const pushTransport = new FakePushTransport();
  const pushStore = new MemoryPushStore();
  const notificationStore = await createMongoNotificationStore(database.db);
  let relayToWake: ChatRelay | null = null;
  const push = createPushService({
    store: pushStore,
    transport: pushTransport,
    vapid: fakeVapidStore,
    readEvent: (id) => stack.repos.events.get(id),
    readNotification: async (id) => {
      const stored = await notificationStore.get(id);
      return stored === null ? null : shownNotification(stored);
    },
    logger: silentLogger,
    wake: () => relayToWake?.wake(),
    now: options.pushNow ?? (() => 1_700_000_000_000 + 60_000),
  });
  stack.bus.subscribe((change) => push.onChange(change));
  const chatRelay = createChatRelay({
    daemon: chatDaemon,
    timers: chatTimers,
    keepAlive: () => push.hasSubscribers(),
    observer: (event) => push.onChatEvent(event),
    ...options.relayOptions,
  });
  relayToWake = chatRelay;
  const app = await buildServer({
    actions: stack.actions,
    push,
    chat: {
      actions: createChatActions({
        repos: stack.repos,
        organize: stack.organize,
        daemon: stack.daemon,
        chat: chatDaemon,
        notifications: notificationStore,
        bus: stack.bus,
        language: "pt-BR",
        ...(options.notifyNow === undefined ? {} : { now: options.notifyNow }),
      }),
      relay: chatRelay,
    },
    timers: options.realHeartbeat === true ? realTimers : chatTimers,
    ...(options.sseCeilingBytes === undefined ? {} : { sseCeilingBytes: options.sseCeilingBytes }),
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
    chatRelay,
    chatTimers,
    push,
    pushTransport,
    pushStore,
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
