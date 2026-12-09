import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OpenAiHttpBackend } from "../../../src/agent/backends/openai-http-backend.js";
import { buildAssistantProfile } from "../../../src/agent/runner/launch-profile.js";
import type { OpenAiHttpBackendSpec } from "../../../src/policy/assistant-config-schema.js";
import { FakeClock } from "../../helpers/fake-clock.js";

class MemKeychain {
  private value: string | null = null;
  read(): string | null {
    return this.value;
  }
  write(key: string): void {
    this.value = key;
  }
  exists(): boolean {
    return this.value !== null;
  }
  remove(): void {
    this.value = null;
  }
}

const LIMITS = { wallClockMs: 10_000, idleMs: 5_000, maxTurns: 3, maxBudgetUsd: null };

describe("OpenAiHttpBackend", () => {
  let server: Server;
  let baseUrl: string;
  let lastAuth: string | undefined;
  let lastBody: string | undefined;
  let status = 200;
  let responseBody = JSON.stringify({ choices: [{ message: { content: "9router reply" } }] });
  const keychain = new MemKeychain();
  const clock = new FakeClock();

  beforeEach(async () => {
    lastAuth = undefined;
    lastBody = undefined;
    status = 200;
    responseBody = JSON.stringify({ choices: [{ message: { content: "9router reply" } }] });
    keychain.write("test-api-key");
    server = createServer((req, res) => {
      lastAuth = req.headers.authorization;
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        lastBody = Buffer.concat(chunks).toString("utf8");
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(responseBody);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    baseUrl = `http://127.0.0.1:${port}/v1`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  });

  function spec(): OpenAiHttpBackendSpec {
    return {
      id: "9router",
      kind: "openai-http",
      baseUrl,
      model: "nim-combo",
      keyRef: "keychain:9router",
      classes: ["aux-no-tools"],
    };
  }

  function request(prompt = "corrija isto") {
    return {
      runId: "run-1",
      prompt,
      sessionId: "sess",
      resume: false,
      cwd: "/tmp",
      profile: buildAssistantProfile({
        home: "/home/owner",
        stateDir: "/home/owner/.wa-agent",
        workspaceDir: "/tmp",
        parentEnv: {},
        model: "sonnet",
        allowedTools: [],
      }),
      signal: new AbortController().signal,
      limits: LIMITS,
      taskClass: "aux-no-tools" as const,
    };
  }

  it("Given a loopback 9router and a stored API key, When an aux-no-tools run runs, Then it POSTs chat/completions and returns the model text", async () => {
    const backend = new OpenAiHttpBackend(spec(), { keychain, clock });
    const result = await backend.run(request());
    expect(result.ok).toBe(true);
    expect(result.text).toBe("9router reply");
    expect(lastAuth).toBe("Bearer test-api-key");
    expect(JSON.parse(lastBody ?? "{}")).toMatchObject({
      model: "nim-combo",
      stream: false,
      messages: [{ role: "user", content: "corrija isto" }],
    });
  });

  it("Given no API key in the Keychain, When the backend runs, Then it fails with not_logged_in", async () => {
    keychain.remove();
    const backend = new OpenAiHttpBackend(spec(), { keychain, clock });
    const result = await backend.run(request());
    expect(result.ok).toBe(false);
    expect(result.failure).toBe("not_logged_in");
  });

  it("Given the server returns 401, When the backend runs, Then it fails with not_logged_in", async () => {
    status = 401;
    responseBody = JSON.stringify({ error: { message: "bad key" } });
    const backend = new OpenAiHttpBackend(spec(), { keychain, clock });
    const result = await backend.run(request());
    expect(result.failure).toBe("not_logged_in");
  });

  it("Given the server returns 429, When the backend runs, Then it fails with usage_limit", async () => {
    status = 429;
    responseBody = "{}";
    const backend = new OpenAiHttpBackend(spec(), { keychain, clock });
    const result = await backend.run(request());
    expect(result.failure).toBe("usage_limit");
  });

  it("Given the server returns 503, When the backend runs, Then it fails with backend_unavailable", async () => {
    status = 503;
    const backend = new OpenAiHttpBackend(spec(), { keychain, clock });
    const result = await backend.run(request());
    expect(result.failure).toBe("backend_unavailable");
  });

  it("Given the HTTP server answers 302 to a non-loopback URL, When the backend runs, Then it uses redirect error and does not succeed", async () => {
    let seenRedirect: RequestRedirect | undefined;
    const redirectPort = await new Promise<number>((resolve) => {
      const redir = createServer((req, res) => {
        if (req.url === "/v1/chat/completions") {
          res.writeHead(302, { Location: "http://192.0.2.1/v1/chat/completions" });
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
      });
      redir.listen(0, "127.0.0.1", () => resolve((redir.address() as AddressInfo).port));
    });
    const redirectBase = `http://127.0.0.1:${redirectPort}/v1`;
    const trackingFetch: typeof fetch = async (url, init) => {
      seenRedirect = init?.redirect;
      return fetch(url, init);
    };
    const backend = new OpenAiHttpBackend(
      { ...spec(), baseUrl: redirectBase },
      { keychain, clock, fetch: trackingFetch },
    );
    const result = await backend.run(request());
    expect(seenRedirect).toBe("error");
    expect(result.ok).toBe(false);
    expect(result.failure).toMatch(/backend_unavailable|api_error/);
  });

  it("Given assistant-turn with mcpConfig.wa, When the backend runs, Then it answers via chat/completions (text only)", async () => {
    const backend = new OpenAiHttpBackend(spec(), { keychain, clock });
    const result = await backend.run({
      ...request("user message"),
      mcpConfig: { wa: { command: "/bin/wa", args: [], env: {} } },
      taskClass: "assistant-turn",
    });
    expect(result.ok).toBe(true);
    expect(result.text).toBe("9router reply");
    expect(JSON.parse(lastBody ?? "{}")).toMatchObject({
      messages: [{ role: "user", content: "user message" }],
    });
  });
});
