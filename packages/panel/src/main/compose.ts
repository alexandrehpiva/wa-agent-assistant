/**
 * Composition root: wires configuration, MongoDB, repositories, the change bus, the daemon client, the use
 * cases and the HTTP server. The daemon client and the ingest are supplied by the caller (`ServeOptions`), so
 * this file does not depend on how they are built.
 */
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import pino from "pino";
import { type Actions, createActions, createChatActions } from "../actions/index.js";
import { createChatRelay, realTimers } from "../chat/index.js";
import type { Config, PanelState } from "../config/index.js";
import { type ChangeBus, createChangeBus } from "../contracts/bus.js";
import type { ChatDaemonPort, ChatRelay } from "../contracts/chat.js";
import { type NotificationStore, shownNotification } from "../contracts/notifications.js";
import type { OrganizeLimits, OrganizeStore } from "../contracts/organize.js";
import type { DaemonPort, Repositories } from "../contracts/ports.js";
import type { PushPort, PushSubscriptionStore, PushTransport } from "../contracts/push.js";
import { buildServer, listenLoopback } from "../http/index.js";
import { createPushService } from "../push/service.js";
import { createWebPushTransport, generateVapidPair } from "../push/transport.js";
import { createVapidKeyStore } from "../push/vapid-file.js";
import {
  connectMongo,
  createMongoNotificationStore,
  createMongoPushStore,
  createMongoRepositories,
  createOrganizeStore,
} from "../store/index.js";
import { packageVersion, webRootPath } from "./paths.js";

export interface DaemonFactoryInput {
  /** Path of the daemon's unix socket (from the configuration). */
  socketPath: string;
  config: Config;
}

export interface IngestContext {
  repos: Repositories;
  /** The organization engine's store: the ingest writes subjects, statuses and pending items through it. */
  organize: OrganizeStore;
  daemon: DaemonPort;
  bus: ChangeBus;
  config: Config;
}

export interface RunningIngest {
  stop(): Promise<void>;
}

export interface AppDeps {
  config: Config;
  ownerToken: string;
  agentToken: string;
  repos: Repositories;
  organize: OrganizeStore;
  /** Hourly step limit source; the registry default (60) when absent. */
  limits?: OrganizeLimits;
  daemon: DaemonPort;
  /** The assistant's web channel: control calls and the event stream the chat relay follows. */
  chatDaemon: ChatDaemonPort;
  bus: ChangeBus;
  /** The devices subscribed to Web Push. */
  pushStore: PushSubscriptionStore;
  /** The direct notifications of the assistant. */
  notificationStore: NotificationStore;
  /** Where the VAPID pair lives (`vapid.json` in the state directory); made on the first need. */
  vapidPath: string;
  /** Sends the pushes; the real one talks to the browsers' push services, a test gives a fake. */
  pushTransport?: PushTransport;
  webRoot: string | null;
  version: string;
  logLevel: string;
}

export interface App {
  app: FastifyInstance;
  actions: Actions;
  /** The subscription to the assistant's chat stream shared by the open browsers. */
  relay: ChatRelay;
  push: PushPort;
}

/** Who a push service may write to about the keys: the panel's own https address when it has one. */
function vapidSubject(remoteHosts: readonly string[]): string {
  const host = remoteHosts[0];
  return host === undefined ? "mailto:wa-panel@example.com" : `https://${host}`;
}

/** Builds the use cases and the HTTP server over ready repositories and a daemon client. Does not listen. */
export async function createApp(deps: AppDeps): Promise<App> {
  const actions = createActions({
    repos: deps.repos,
    organize: deps.organize,
    ...(deps.limits === undefined ? {} : { limits: deps.limits }),
    daemon: deps.daemon,
    bus: deps.bus,
    language: deps.config.language,
    version: deps.version,
  });
  const vapid = createVapidKeyStore({
    path: deps.vapidPath,
    subject: vapidSubject(deps.config.remoteHosts),
    generate: generateVapidPair,
  });
  const pushLog = pino({ name: "push" });
  let relayToWake: ChatRelay | null = null;
  const push = createPushService({
    store: deps.pushStore,
    transport: deps.pushTransport ?? createWebPushTransport(vapid),
    vapid,
    readEvent: (id) => deps.repos.events.get(id),
    readNotification: async (id) => {
      const stored = await deps.notificationStore.get(id);
      return stored === null ? null : shownNotification(stored);
    },
    logger: {
      warn: (fields, message) => pushLog.warn(fields, message),
      error: (fields, message) => pushLog.error(fields, message),
    },
    wake: () => relayToWake?.wake(),
  });
  deps.bus.subscribe((change) => push.onChange(change));
  const relay = createChatRelay({
    daemon: deps.chatDaemon,
    timers: realTimers,
    keepAlive: () => push.hasSubscribers(),
    observer: (event) => push.onChatEvent(event),
  });
  relayToWake = relay;
  const chatActions = createChatActions({
    repos: deps.repos,
    organize: deps.organize,
    daemon: deps.daemon,
    chat: deps.chatDaemon,
    notifications: deps.notificationStore,
    bus: deps.bus,
    language: deps.config.language,
  });
  const app = await buildServer({
    actions,
    chat: { actions: chatActions, relay },
    push,
    timers: realTimers,
    bus: deps.bus,
    ownerToken: deps.ownerToken,
    agentToken: deps.agentToken,
    port: deps.config.port,
    remoteHosts: deps.config.remoteHosts,
    tailnetOwnerLogins: deps.config.tailnetOwnerLogins,
    webRoot: deps.webRoot,
    logLevel: deps.logLevel,
  });
  return { app, actions, relay, push };
}

export interface ServeOptions {
  state: PanelState;
  /** Builds the daemon client. Required: the panel cannot be composed without it. */
  createDaemon(input: DaemonFactoryInput): DaemonPort;
  /** Builds the client of the assistant's web channel. Required: the chat cannot be composed without it. */
  createChatDaemon(input: DaemonFactoryInput): ChatDaemonPort;
  /** Starts the ingest (follower, classifier). Optional until the ingest is available. */
  startIngest?(context: IngestContext): Promise<RunningIngest> | RunningIngest;
  /** Folder of the built UI. Defaults to `dist/web` of the package. */
  webRoot?: string | null;
  logLevel?: string;
  /** Stop on SIGINT and SIGTERM. Default true. */
  handleSignals?: boolean;
  /** Name of the MongoDB database. Defaults to the panel's own; tests give each run a database of its own. */
  databaseName?: string;
}

export interface RunningServer {
  port: number;
  /** Stops the ingest, the HTTP server and the MongoDB connection. Safe to call more than once. */
  close(): Promise<void>;
  /** Resolves when the server has stopped. */
  closed: Promise<void>;
}

export async function runServe(options: ServeOptions): Promise<RunningServer> {
  const { state } = options;
  const connection = await connectMongo(state.mongoUrl, options.databaseName);
  let ingest: RunningIngest | null = null;
  let app: FastifyInstance | null = null;
  let relay: ChatRelay | null = null;
  let push: PushPort | null = null;
  try {
    const repos = await createMongoRepositories(connection.db);
    const bus = createChangeBus();
    const daemon = options.createDaemon({ socketPath: state.config.daemonSocket, config: state.config });
    const organize = createOrganizeStore(connection.client, connection.db);
    ({ app, relay, push } = await createApp({
      config: state.config,
      ownerToken: state.ownerToken,
      agentToken: state.agentToken,
      repos,
      organize,
      // The hourly step limit is the owner's setting (`panel.organizeStepsPerHour`), read at every step.
      limits: repos.settings,
      daemon,
      chatDaemon: options.createChatDaemon({ socketPath: state.config.daemonSocket, config: state.config }),
      bus,
      pushStore: await createMongoPushStore(connection.db),
      notificationStore: await createMongoNotificationStore(connection.db),
      vapidPath: join(state.paths.dir, "vapid.json"),
      webRoot: options.webRoot === undefined ? webRootPath() : options.webRoot,
      version: packageVersion(),
      logLevel: options.logLevel ?? "info",
    }));
    await listenLoopback(app, state.config.port);
    await push.start();
    await relay.start();
    ingest = (await options.startIngest?.({ repos, organize, daemon, bus, config: state.config })) ?? null;
  } catch (error) {
    await ingest?.stop().catch(() => undefined);
    await relay?.close().catch(() => undefined);
    await app?.close().catch(() => undefined);
    await connection.close().catch(() => undefined);
    throw error;
  }

  const runningApp = app;
  const runningRelay = relay;
  const runningIngest = ingest;
  let settle: { resolve(): void; reject(error: unknown): void } = {
    resolve: () => undefined,
    reject: () => undefined,
  };
  const closed = new Promise<void>((resolve, reject) => {
    settle = { resolve, reject };
  });
  const onSignal = (): void => {
    close().catch(() => undefined);
  };
  let closing: Promise<void> | null = null;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      try {
        await runningIngest?.stop();
        await runningRelay.close();
        await runningApp.close();
        await connection.close();
        settle.resolve();
      } catch (error) {
        settle.reject(error);
        throw error;
      }
    })();
    return closing;
  };
  if (options.handleSignals ?? true) {
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  }
  return { port: state.config.port, close, closed };
}
