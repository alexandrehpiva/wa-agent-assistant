import { mkdtempSync, rmSync } from "node:fs";
import { type IncomingMessage, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AssistantModuleDescriptor, ModuleStreamRoute } from "../../src/core/agent-ports.js";
import { WaError } from "../../src/core/types.js";
import {
  createDaemonServer,
  type DaemonServer,
  STREAM_BACKLOG_LIMIT_BYTES,
} from "../../src/daemon/server.js";
import type { RpcTarget } from "../../src/service/ports.js";

let dir: string;
let server: DaemonServer | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wa-stream-"));
});
afterEach(async () => {
  await server?.close();
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

const socketPath = () => join(dir, "d.sock");

function moduleWith(routes: Record<string, ModuleStreamRoute>, name = "streamy"): AssistantModuleDescriptor {
  return { name, rpcRoutes: {}, streamRoutes: routes, mcpTools: [], cliCommands: [] };
}

async function serve(...modules: AssistantModuleDescriptor[]): Promise<void> {
  server = createDaemonServer({ api: {} as RpcTarget, socketPath: socketPath(), modules });
  await server.listen();
}

/** Opens a GET and resolves with the response as soon as its headers arrive. */
function open(
  path: string,
  headers: Record<string, string> = {},
  method = "GET",
): Promise<{ res: IncomingMessage; abort: () => void }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: socketPath(), path, method, headers }, (res) =>
      resolve({ res, abort: () => req.destroy() }),
    );
    req.on("error", reject);
    req.end();
  });
}

const readAll = (res: IncomingMessage): Promise<string> =>
  new Promise((resolve) => {
    let text = "";
    res.setEncoding("utf8");
    res.on("data", (chunk: string) => {
      text += chunk;
    });
    res.on("end", () => resolve(text));
    res.on("error", () => resolve(text));
  });

describe("module stream routes", () => {
  it("given a stream that writes nothing yet, when a client opens it, then the 200 headers arrive before the first line", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await serve(
      moduleWith({
        events: {
          actors: ["cli"],
          open: () => ({ contentType: "application/x-ndjson", run: () => held }),
        },
      }),
    );
    const { res, abort } = await open("/stream/events", { "x-wa-actor": "cli" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("application/x-ndjson");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    release();
    abort();
  });

  it("given a stream that writes lines and ends, when a client reads it, then it gets the lines in order and the stream closes", async () => {
    await serve(
      moduleWith({
        events: {
          actors: ["cli"],
          open: (ctx) => ({
            contentType: "application/x-ndjson",
            run: (sink) => {
              sink.write(`${JSON.stringify({ after: ctx.query.get("after") })}\n`);
              sink.write('{"n":2}\n');
            },
          }),
        },
      }),
    );
    const { res } = await open("/stream/events?after=7", { "x-wa-actor": "cli" });
    expect(await readAll(res)).toBe('{"after":"7"}\n{"n":2}\n');
  });

  it("given an open stream, when the client closes, then the signal of the route aborts", async () => {
    let signalAborted: () => void = () => {};
    const aborted = new Promise<void>((resolve) => {
      signalAborted = resolve;
    });
    await serve(
      moduleWith({
        events: {
          actors: ["cli"],
          open: () => ({
            contentType: "application/x-ndjson",
            run: (_sink, signal) =>
              new Promise<void>((resolve) => {
                signal.addEventListener("abort", () => {
                  signalAborted();
                  resolve();
                });
              }),
          }),
        },
      }),
    );
    const { abort } = await open("/stream/events", { "x-wa-actor": "cli" });
    abort();
    await aborted;
  });

  it("given a route that refuses while opening, when a client opens it, then it gets the error envelope and its status", async () => {
    await serve(
      moduleWith({
        events: {
          actors: ["cli"],
          open: () => {
            throw new WaError("POLICY_DENIED", "off", { reason: "channel_disabled" });
          },
        },
      }),
    );
    const { res } = await open("/stream/events", { "x-wa-actor": "cli" });
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(await readAll(res))).toEqual({
      ok: false,
      error: { code: "POLICY_DENIED", message: "off", details: { reason: "channel_disabled" } },
    });
  });

  it("given a route for the command-line actor, when the caller is mcp, session or assistant without proof, then each is refused", async () => {
    await serve(
      moduleWith({
        events: { actors: ["cli"], open: () => ({ contentType: "text/plain", run: () => undefined }) },
      }),
    );
    const callers: Record<string, string>[] = [
      {},
      { "x-wa-actor": "mcp" },
      { "x-wa-actor": "assistant" },
      { "x-wa-actor": "assistant", "x-wa-run-token": "forged" },
      { "x-wa-actor": "session" },
      { "x-wa-actor": "session", "x-wa-notify-token": "forged" },
    ];
    for (const headers of callers) {
      const { res } = await open("/stream/events", headers);
      expect(res.statusCode, JSON.stringify(headers)).toBe(403);
      await readAll(res);
    }
  });

  it("given a stream route, when it is called with another method or an unknown name, then it is refused", async () => {
    await serve(
      moduleWith({
        events: { actors: ["cli"], open: () => ({ contentType: "text/plain", run: () => undefined }) },
      }),
    );
    const post = await open("/stream/events", { "x-wa-actor": "cli" }, "POST");
    expect(post.res.statusCode).toBe(400);
    await readAll(post.res);
    const unknown = await open("/stream/nope", { "x-wa-actor": "cli" });
    expect(unknown.res.statusCode).toBe(404);
    await readAll(unknown.res);
  });

  it("given two modules that declare the same stream name, when creating the server, then it throws", () => {
    const route: ModuleStreamRoute = {
      actors: ["cli"],
      open: () => ({ contentType: "x", run: () => undefined }),
    };
    expect(() =>
      createDaemonServer({
        api: {} as RpcTarget,
        socketPath: socketPath(),
        modules: [moduleWith({ events: route }, "one"), moduleWith({ events: route }, "two")],
      }),
    ).toThrow(/duplicate stream route/);
  });

  it("given a client that does not read, when the route keeps writing, then the client is cut and the write says so", async () => {
    let finish: (value: { cutAt: number }) => void = () => {};
    const outcome = new Promise<{ cutAt: number }>((resolve) => {
      finish = resolve;
    });
    await serve(
      moduleWith({
        events: {
          actors: ["cli"],
          open: () => ({
            contentType: "application/x-ndjson",
            run: (sink) => {
              const chunk = `${"x".repeat(1_000_000)}\n`;
              for (let i = 0; i < 64; i++) {
                if (!sink.write(chunk)) {
                  finish({ cutAt: i });
                  return;
                }
              }
              finish({ cutAt: -1 });
            },
          }),
        },
      }),
    );
    const { res, abort } = await open("/stream/events", { "x-wa-actor": "cli" });
    res.pause();
    const { cutAt } = await outcome;
    expect(cutAt).toBeGreaterThan(0);
    expect(cutAt * 1_000_000).toBeGreaterThan(STREAM_BACKLOG_LIMIT_BYTES - 1_000_000);
    abort();
  });
});
