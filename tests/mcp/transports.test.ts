import { request } from "node:http";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { afterEach, describe, expect, it } from "vitest";
import { createGuardedFetch, type RunningHttpServer, startHttpServer } from "../../src/mcp/http.js";
import { MCP_USAGE, parseMcpArgs } from "../../src/mcp/main.js";
import { createMcpServer } from "../../src/mcp/server.js";
import { FakeWaApi } from "../helpers/fake-api.js";

const initializeBody = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } },
};

function post(url: string, headers: Record<string, string>, body: unknown = initializeBody): Request {
  return new Request(url, {
    method: "POST",
    // `new Request` does not fill in `Host`; the real HTTP server always receives it, so we simulate it here.
    headers: {
      host: new URL(url).host,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

describe("Streamable HTTP guard", () => {
  const factory = () => createMcpServer(new FakeWaApi());

  it("Given a local request without token configured, When initializing, Then it is served", async () => {
    const guarded = createGuardedFetch(factory);

    const response = await guarded.fetch(post("http://127.0.0.1:8765/mcp", {}));

    expect(response.status).toBe(200);
    expect(await response.text()).toContain("wa-agent-assistant");
  });

  it("Given a non-local Host header (DNS rebinding), When requested, Then it is rejected with 403", async () => {
    const guarded = createGuardedFetch(factory);

    const response = await guarded.fetch(post("http://evil.example:8765/mcp", {}));

    expect(response.status).toBe(403);
  });

  it("Given a non-local Origin header, When requested, Then it is rejected with 403 even with a good Host", async () => {
    const guarded = createGuardedFetch(factory);

    const response = await guarded.fetch(
      post("http://127.0.0.1:8765/mcp", { origin: "https://evil.example" }),
    );

    expect(response.status).toBe(403);
  });

  it("Given a local browser Origin, When requested, Then it is allowed", async () => {
    const guarded = createGuardedFetch(factory);

    const response = await guarded.fetch(
      post("http://127.0.0.1:8765/mcp", { origin: "http://localhost:3000" }),
    );

    expect(response.status).toBe(200);
  });

  it("Given a configured token, When it is missing or wrong, Then 401; when right, Then 200", async () => {
    const guarded = createGuardedFetch(factory, { token: "s3cret-token" });

    const none = await guarded.fetch(post("http://127.0.0.1:8765/mcp", {}));
    const wrong = await guarded.fetch(post("http://127.0.0.1:8765/mcp", { authorization: "Bearer nope" }));
    const right = await guarded.fetch(
      post("http://127.0.0.1:8765/mcp", { authorization: "Bearer s3cret-token" }),
    );

    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toContain("Bearer");
    expect(wrong.status).toBe(401);
    expect(right.status).toBe(200);
  });

  it("Given another path, When requested, Then 404", async () => {
    const guarded = createGuardedFetch(factory);

    const response = await guarded.fetch(post("http://127.0.0.1:8765/other", {}));

    expect(response.status).toBe(404);
  });

  it("Given a tools/call over HTTP, When the tool runs, Then the result carries structuredContent", async () => {
    const guarded = createGuardedFetch(factory);

    const response = await guarded.fetch(
      post(
        "http://127.0.0.1:8765/mcp",
        {},
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "wa_status", arguments: {} } },
      ),
    );

    const text = await response.text();
    expect(response.status).toBe(200);
    expect(text).toContain("structuredContent");
    expect(text).toContain('"state":"connected"');
  });
});

describe("Streamable HTTP server", () => {
  let running: RunningHttpServer | undefined;
  afterEach(async () => {
    await running?.close();
    running = undefined;
  });

  function rawPost(port: number, headers: Record<string, string>): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const body = JSON.stringify(initializeBody);
      const req = request(
        {
          host: "127.0.0.1",
          port,
          path: "/mcp",
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            ...headers,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () =>
            resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
          );
        },
      );
      req.on("error", reject);
      req.end(body);
    });
  }

  it("Given a started server, Then it listens on loopback only and serves a valid request", async () => {
    running = await startHttpServer(() => createMcpServer(new FakeWaApi()), { port: 0, token: "tok" });

    expect(running.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    const address = running.server.address();
    expect(typeof address === "object" && address?.address).toBe("127.0.0.1");
    const ok = await rawPost(running.port, { authorization: "Bearer tok" });
    expect(ok.status).toBe(200);
    expect(ok.body).toContain("wa-agent-assistant");
  });

  it("Given a spoofed Host header on the real socket, When requested, Then 403", async () => {
    running = await startHttpServer(() => createMcpServer(new FakeWaApi()), { port: 0 });

    const spoofed = await rawPost(running.port, { host: "attacker.example" });
    const noToken = await startHttpServer(() => createMcpServer(new FakeWaApi()), { port: 0, token: "x" });
    const unauthorized = await rawPost(noToken.port, {});
    await noToken.close();

    expect(spoofed.status).toBe(403);
    expect(unauthorized.status).toBe(401);
  });
});

describe("stdio serving", () => {
  it("Given serveStdio over a linked transport, When a client initializes and lists tools, Then the server answers", async () => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const handle = serveStdio(() => createMcpServer(new FakeWaApi()), { transport: serverSide });
    const received = new Promise<Record<string, unknown>>((resolve) => {
      clientSide.onmessage = (message) => resolve(message as unknown as Record<string, unknown>);
    });
    await clientSide.start();

    await clientSide.send(initializeBody as never);
    const response = await received;

    expect(response.id).toBe(1);
    expect(JSON.stringify(response)).toContain("wa-agent-assistant");
    await handle.close();
  });
});

describe("wa-mcp arguments", () => {
  it("Given no arguments, Then stdio is the default", () => {
    expect(parseMcpArgs([])).toMatchObject({ http: false, help: false });
  });

  it("Given --http with --port in both spellings, Then they are parsed", () => {
    expect(parseMcpArgs(["--http", "--port", "9000"])).toMatchObject({ http: true, port: 9000 });
    expect(parseMcpArgs(["--http", "--port=9001", "--home=/tmp/x"])).toMatchObject({
      port: 9001,
      home: "/tmp/x",
    });
  });

  it("Given a bad port or unknown flag, Then it throws with a clear message", () => {
    expect(() => parseMcpArgs(["--port", "abc"])).toThrow("Invalid --port");
    expect(() => parseMcpArgs(["--port"])).toThrow("Invalid --port");
    expect(() => parseMcpArgs(["--bogus"])).toThrow("Unknown argument: --bogus");
    expect(MCP_USAGE).toContain("WA_MCP_TOKEN");
  });
});
