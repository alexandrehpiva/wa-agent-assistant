/**
 * Hub of the group browser: an MCP server over HTTP, on 127.0.0.1 only, inside the daemon, plus the registry of runs.
 * Each group run gets a fresh token (`Authorization` header, in the 0600 `--mcp-config`) that is valid ONLY for its
 * own session; when the run ends the session is closed (process stopped, profile deleted) and the token dies.
 * The browser only starts on the first tool call. It speaks the minimum of MCP: initialize, tools/list, tools/call, ping.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callListTool, isListTool, type ListBinding, listToolList, listToolTrace } from "../list-tools.js";
import type { PhotoResolver } from "../photo-fetch.js";
import type { ShoppingListStore } from "../shopping-list.js";
import { type GroupTraceRun, traceUrl } from "../trace.js";
import { createPinnedProxy, type PinnedProxy, type ProxyDeps } from "./proxy.js";
import { BrowserSession, type BrowserSessionDeps } from "./session.js";
import { GROUP_BROWSER_TMP_PREFIX } from "./tmp-sweep.js";
import { callTool, toolList } from "./tools.js";

/** Profile copied from the owner's browser, already filtered to the domains (the hub deletes it at the end of the run). */
export interface LoggedProfile {
  dir: string;
  profileDirectory: string;
  domains: readonly string[];
  executable: string;
  cleanup(): Promise<void>;
}

/** Shopping list bound to a run: its group's list, and only that. */
export interface RunList {
  store: ShoppingListStore;
  binding: ListBinding;
}

export interface BrowserRunHandle {
  /** `http://127.0.0.1:<port>/mcp` and this run's token. */
  url: string;
  token: string;
  session: BrowserSession;
  /** Stops the browser, deletes the profile and invalidates the token. */
  close(): Promise<void>;
}

export interface BrowserHubDeps {
  /** Chromium executable (`null` = none on the machine: the hub does not even start). */
  executable(): string | null;
  resolve?: PhotoResolver;
  proxy?: ProxyDeps;
  session?: Partial<BrowserSessionDeps>;
  tmpRoot?: string;
  logger?: { info(obj: object, msg?: string): void; warn(obj: object, msg?: string): void };
}

const MAX_BODY = 256 * 1024;
const PROTOCOL_VERSION = "2025-06-18";

/** Run with the list only (no browser): serves `list_*` and nothing else. */
export interface ListRunHandle {
  url: string;
  token: string;
  close(): Promise<void>;
}

interface Run {
  token: string;
  /** `null` = run with the shopping list only: no browser tools. */
  session: BrowserSession | null;
  list: RunList | null;
  tmpDir: string;
  logged: LoggedProfile | null;
  trace: GroupTraceRun | null;
}

/** Trace event of a tool: arguments and a summary of the result; in the logged-in window, only domain and size. */
export function toolTrace(
  logged: boolean,
  name: string,
  rawArgs: unknown,
  out: { text: string; isError: boolean },
  tookMs: number,
): Record<string, unknown> {
  const args = (rawArgs ?? {}) as Record<string, unknown>;
  const safeArgs: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (k === "url" && typeof v === "string") safeArgs[k] = traceUrl(v, logged);
    else if (logged && (k === "text" || k === "selector")) safeArgs[k] = "[omitted]";
    else safeArgs[k] = v;
  }
  const status = /http status: (\d{3})/.exec(out.text)?.[1];
  const url = /^url: (\S+)/m.exec(out.text)?.[1];
  const title = /^title: (.*)$/m.exec(out.text)?.[1];
  return {
    source: "browser",
    name,
    args: safeArgs,
    ok: !out.isError,
    took_ms: tookMs,
    chars: out.text.length,
    status: status ? Number(status) : undefined,
    url: url ? traceUrl(url, logged) : undefined,
    title: logged ? undefined : title,
    head: logged ? undefined : out.text.slice(0, 300),
    error: out.isError ? out.text.slice(0, 200) : undefined,
  };
}

export class BrowserHub {
  private server: http.Server | null = null;
  private proxy: PinnedProxy | null = null;
  private port = 0;
  private starting: Promise<void> | null = null;
  private proxyStarting: Promise<PinnedProxy> | null = null;
  private readonly runs = new Map<string, Run>();

  constructor(private readonly deps: BrowserHubDeps) {}

  available(): boolean {
    return this.deps.executable() !== null;
  }

  private async ensureServer(): Promise<void> {
    this.starting ??= (async () => {
      this.server = http.createServer((req, res) => {
        // A client that aborts mid-body must not become an unhandled rejection.
        this.handle(req, res).catch(() => res.destroy());
      });
      await new Promise<void>((done) => (this.server as http.Server).listen(0, "127.0.0.1", done));
      this.port = ((this.server as http.Server).address() as AddressInfo).port;
    })();
    await this.starting;
  }

  /** The browser proxy only starts when there is a browser (a run with the shopping list only does not need it). */
  private async ensureProxy(): Promise<PinnedProxy> {
    this.proxyStarting ??= createPinnedProxy({
      ...(this.deps.resolve ? { resolve: this.deps.resolve } : {}),
      ...this.deps.proxy,
    }).then((proxy) => {
      this.proxy = proxy;
      return proxy;
    });
    return this.proxyStarting;
  }

  /** Opens a run with only the group's shopping list (no Chromium, no browser session). */
  async openListRun(list: RunList, trace: GroupTraceRun | null = null): Promise<ListRunHandle> {
    await this.ensureServer();
    const token = randomBytes(24).toString("hex");
    this.runs.set(token, { token, session: null, list, tmpDir: "", logged: null, trace });
    return {
      url: `http://127.0.0.1:${this.port}/mcp`,
      token,
      close: async () => {
        this.runs.delete(token);
      },
    };
  }

  /** Opens the session (still without a browser) of a run; `logged` = logged-in session window. */
  async openRun(
    logged: LoggedProfile | null,
    trace: GroupTraceRun | null = null,
    list: RunList | null = null,
  ): Promise<BrowserRunHandle> {
    const executable = logged?.executable ?? this.deps.executable();
    if (!executable) throw new Error("no Chromium browser found on this machine");
    await this.ensureServer();
    const proxy = await this.ensureProxy();
    const token = randomBytes(24).toString("hex");
    const root = this.deps.tmpRoot ?? tmpdir();
    await mkdir(root, { recursive: true, mode: 0o700 });
    const tmpDir = await mkdtemp(join(root, GROUP_BROWSER_TMP_PREFIX));
    const session = new BrowserSession({
      executable,
      profileDir: logged ? logged.dir : tmpDir,
      proxyPort: proxy.port,
      ...(logged ? { logged: { profileDirectory: logged.profileDirectory } } : {}),
      ...(this.deps.resolve ? { resolve: this.deps.resolve } : {}),
      ...(trace ? { trace: (ev: string, data: Record<string, unknown>) => trace.event(ev, data) } : {}),
      ...this.deps.session,
    });
    const run: Run = { token, session, list, tmpDir, logged, trace };
    this.runs.set(token, run);
    return {
      url: `http://127.0.0.1:${this.port}/mcp`,
      token,
      session,
      close: async () => {
        this.runs.delete(token);
        await session.close().catch(() => undefined);
        await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
        await logged?.cleanup().catch(() => undefined);
      },
    };
  }

  async stop(): Promise<void> {
    for (const run of [...this.runs.values()]) {
      this.runs.delete(run.token);
      await run.session?.close().catch(() => undefined);
      if (run.tmpDir) await rm(run.tmpDir, { recursive: true, force: true }).catch(() => undefined);
      await run.logged?.cleanup().catch(() => undefined);
    }
    await this.proxy?.close();
    await new Promise<void>((done) => (this.server ? this.server.close(() => done()) : done()));
    this.server = null;
    this.proxy = null;
    this.proxyStarting = null;
    this.starting = null;
  }

  // ---- HTTP -------------------------------------------------------------------------------------

  private runFor(req: http.IncomingMessage): Run | null {
    const header = req.headers.authorization ?? "";
    const match = /^Bearer ([0-9a-f]{48})$/.exec(header);
    if (!match) return null;
    const given = Buffer.from(match[1] ?? "");
    for (const run of this.runs.values()) {
      const expected = Buffer.from(run.token);
      if (expected.length === given.length && timingSafeEqual(expected, given)) return run;
    }
    return null;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const send = (status: number, body?: unknown): void => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    if (req.url !== "/mcp") return send(404);
    // MCP over POST only (no server SSE stream): GET and DELETE get 405.
    if (req.method !== "POST") return send(405);
    const run = this.runFor(req);
    if (!run) return send(401, { error: "unauthorized" });
    let raw = "";
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > MAX_BODY) return send(413);
    }
    let message: { id?: number | string; method?: string; params?: Record<string, unknown> };
    try {
      message = JSON.parse(raw);
    } catch {
      return send(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
    }
    const reply = (result: unknown): void => send(200, { jsonrpc: "2.0", id: message.id, result });
    switch (message.method) {
      case "initialize":
        return reply({
          protocolVersion:
            typeof message.params?.protocolVersion === "string"
              ? message.params.protocolVersion
              : PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "wa-group-browser", version: "1" },
        });
      case "ping":
        return reply({});
      case "tools/list":
        return reply({ tools: [...(run.session ? toolList() : []), ...(run.list ? listToolList() : [])] });
      case "tools/call": {
        const name = String(message.params?.name ?? "");
        const started = Date.now();
        if (isListTool(name)) {
          const out = run.list
            ? callListTool(run.list.store, run.list.binding, name, message.params?.arguments)
            : { text: `unknown tool: ${name.slice(0, 40)}`, isError: true };
          run.trace?.event("tool", listToolTrace(name, message.params?.arguments, out, Date.now() - started));
          return reply({ content: [{ type: "text", text: out.text }], isError: out.isError });
        }
        if (!run.session) {
          return reply({
            content: [{ type: "text", text: `unknown tool: ${name.slice(0, 40)}` }],
            isError: true,
          });
        }
        const out = await callTool(run.session, name, message.params?.arguments);
        run.trace?.event(
          "tool",
          toolTrace(run.session.loggedIn, name, message.params?.arguments, out, Date.now() - started),
        );
        return reply({ content: [{ type: "text", text: out.text }], isError: out.isError });
      }
      default:
        // Notifications (no id) just get 202; an unknown method with an id gets the standard error.
        if (message.id === undefined) return send(202);
        return send(200, {
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32601, message: "method not found" },
        });
    }
  }
}
