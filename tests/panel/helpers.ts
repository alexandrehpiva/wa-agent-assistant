/**
 * Test double of the subjects panel: a real HTTP server on 127.0.0.1 and an ephemeral port that records every request
 * and answers from a handler, plus a temporary panel home with a connection file. Nothing here touches the real panel
 * folder or the network.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantModuleDescriptor, ModuleRpcContext } from "../../src/core/agent-ports.js";
import type { ActorKind } from "../../src/core/types.js";
import { t } from "../../src/i18n/index.js";
import { createPanelModule } from "../../src/panel/descriptor.js";

/** The refusal texts in the default language (en-US). */
export const NOT_INSTALLED = t("panel.errors.notInstalled");
export const BAD_FILE = t("panel.errors.badFile");
export const NOT_LOCAL = t("panel.errors.notLocal");
export const UNREACHABLE = t("panel.errors.unreachable");
export const UNEXPECTED = t("panel.errors.unexpected");

export const AGENT_TOKEN = "agent-token-for-tests-0123456789";

export interface RecordedRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: IncomingMessage["headers"];
  body: unknown;
}

export interface Reply {
  status?: number;
  json?: unknown;
  raw?: string;
  headers?: Record<string, string>;
  /** Never answer (to prove the deadline). */
  hang?: boolean;
}

export type Handler = (request: RecordedRequest) => Reply;

export const OK_HEALTH = { ok: true, version: "0.0.0", daemon: { reachable: true, state: "open" } };

export class FakePanel {
  readonly requests: RecordedRequest[] = [];
  /** Answer of `GET /api/health`. */
  health: Reply = { json: OK_HEALTH };
  handler: Handler = () => ({ status: 404, json: { error: { code: "not_found", message: "no route" } } });
  private readonly server: Server;
  private readonly sockets = new Set<import("node:net").Socket>();

  private constructor() {
    this.server = createServer((req, res) => void this.handle(req, res));
    this.server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    });
  }

  static async start(): Promise<FakePanel> {
    const panel = new FakePanel();
    await new Promise<void>((resolve) => panel.server.listen(0, "127.0.0.1", resolve));
    return panel;
  }

  get port(): number {
    return (this.server.address() as AddressInfo).port;
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  /** Requests other than the health probe. */
  get calls(): RecordedRequest[] {
    return this.requests.filter((request) => request.path !== "/api/health");
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url ?? "/", this.url);
    const recorded: RecordedRequest = {
      method: req.method ?? "",
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: req.headers,
      body: text === "" ? undefined : JSON.parse(text),
    };
    this.requests.push(recorded);
    const reply: Reply =
      recorded.path === "/api/health" && recorded.method === "GET" ? this.health : this.handler(recorded);
    if (reply.hang) return;
    res.writeHead(reply.status ?? 200, { "content-type": "application/json", ...reply.headers });
    res.end(reply.raw ?? JSON.stringify(reply.json ?? {}));
  }
}

/** A panel home folder with (or without) the connection file `wa-panel setup` writes. */
export function makePanelHome(connection?: { url: string; token?: string } | string): {
  dir: string;
  env: () => NodeJS.ProcessEnv;
  dispose(): void;
} {
  const dir = mkdtempSync(join(tmpdir(), "wa-panel-"));
  if (connection !== undefined) {
    mkdirSync(dir, { recursive: true });
    const content =
      typeof connection === "string"
        ? connection
        : JSON.stringify({ url: connection.url, token: connection.token ?? AGENT_TOKEN });
    writeFileSync(join(dir, "agent.json"), content, { mode: 0o600 });
  }
  return {
    dir,
    env: () => ({ WA_PANEL_HOME: dir }),
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** Calls a route like the daemon does: actor check, input parse, then the route. */
export function caller(module: AssistantModuleDescriptor) {
  return async (method: string, input: unknown, actor: ActorKind = "assistant", signal?: AbortSignal) => {
    const route = module.rpcRoutes[method];
    if (!route) throw new Error(`no route ${method}`);
    if (!route.actors.includes(actor)) throw new Error(`actor ${actor} refused`);
    const ctx: ModuleRpcContext = {
      actor,
      runId: actor === "assistant" ? "run_a" : null,
      ...(signal ? { signal } : {}),
    };
    return route.call(route.schema.parse(input), ctx);
  };
}

export function moduleFor(env: () => NodeJS.ProcessEnv, timeoutMs?: number): AssistantModuleDescriptor {
  return createPanelModule({ env, ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
}

// ---- sample panel records (fictional) ------------------------------------------

export const ANA_SESSION = { code: "s-ana", name: "Kitchen planning" };

export function subjectRecord(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "sub_1",
    title: "Reforma da cozinha",
    status: "Waiting for Ana to pick the tiles.",
    state: "open",
    sessions: [ANA_SESSION],
    openPendingCount: 1,
    lastActivityAt: 1_800_000_000_000,
    createdAt: 1_799_000_000_000,
    updatedAt: 1_800_000_000_000,
    createdBy: "classifier",
    ...over,
  };
}

export function eventRecord(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "evt_1",
    subjectId: "sub_1",
    kind: "owner_message",
    at: 1_800_000_000_000,
    summary: "Ana asked for a quote for the countertop.",
    sessions: [],
    pending: {
      title: "Send the quote to Ana",
      status: "open",
      openedAt: 1_800_000_000_000,
      doneAt: null,
      doneBy: null,
    },
    source: { type: "whatsapp", messageId: "3EB0ABCDEF", seq: 7 },
    viewId: null,
    createdBy: "classifier",
    createdAt: 1_800_000_000_100,
    ...over,
  };
}

export function viewRecord(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "view_1",
    subjectId: "sub_1",
    title: "Kitchen budget",
    format: "markdown",
    createdAt: 1_800_000_000_000,
    updatedAt: 1_800_000_000_000,
    ...over,
  };
}
