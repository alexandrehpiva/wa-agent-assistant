import type { Actions, ChatActions } from "../actions/index.js";
import type { ChangeBus } from "../contracts/bus.js";
import type { ChatRelay, Timers } from "../contracts/chat.js";
import type { PushPort } from "../contracts/push.js";

export type Role = "owner" | "agent" | "link";

/** Who may call a route. `public` needs no credential. */
export type Access = "public" | readonly Role[];

declare module "fastify" {
  interface FastifyContextConfig {
    access?: Access;
  }
  interface FastifyRequest {
    /** Set by the guard hook once the credential is checked. */
    role: Role | null;
  }
}

export interface HttpDeps {
  actions: Actions;
  /** The chat: its use cases and the relay of the assistant's event stream. */
  chat: { actions: ChatActions; relay: ChatRelay };
  bus: ChangeBus;
  /** Web Push: the device subscriptions and what decides a notification. */
  push: PushPort;
  ownerToken: string;
  agentToken: string;
  /** Port the server listens on; the Host and Origin checks compare against it. */
  port: number;
  /** Extra `host[:port]` accepted by the Host and Origin checks (ADR 0005). Empty means loopback only. */
  remoteHosts?: readonly string[];
  /** Tailscale logins accepted as the owner on a remote host (ADR 0005). Empty means the sign-in is off. */
  tailnetOwnerLogins?: readonly string[];
  /** Folder of the built web UI, or null when it is not built. */
  webRoot: string | null;
  /** Pino level, or `silent`. */
  logLevel: string;
  /** Where the logs go; defaults to stdout. */
  logStream?: NodeJS.WritableStream;
  /** Interval of the SSE heartbeat. */
  heartbeatMs?: number;
  /** Clock of the SSE heartbeat. */
  timers: Timers;
  /** Bytes a browser stream may leave unread before it is cut (default 1 MB). */
  sseCeilingBytes?: number;
}

export const SESSION_COOKIE = "wa_panel_session";
export const SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
export const LOOPBACK_HOST = "127.0.0.1";
