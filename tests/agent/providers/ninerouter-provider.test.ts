import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingHttpHeaders, Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClaudeCliRouter } from "../../../src/agent/backends/index.js";
import { failureOfStatus, GatewayRelay, relayedPath } from "../../../src/agent/providers/gateway-relay.js";
import { gatewayConfigDir, NineRouterProvider } from "../../../src/agent/providers/ninerouter-provider.js";
import type { RunnerRequest } from "../../../src/agent/runner/claude-runner.js";
import { buildAssistantProfile, buildGroupProfile } from "../../../src/agent/runner/launch-profile.js";
import { SqliteAgentStore } from "../../../src/agent/store/agent-store.js";
import {
  type BackendSpec,
  HOME_BACKEND_ID,
  type NineRouterBackendSpec,
} from "../../../src/policy/assistant-config-schema.js";
import { ev, FakeClaudeProcess, scenarios } from "../../helpers/fake-claude-runner.js";
import { FakeClock } from "../../helpers/fake-clock.js";

const SESSION = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const NINE_KEY = "nine-secret-key";

/** Fake 9router: records what it received and answers whatever the test sets up. */
class FakeGateway {
  server!: Server;
  url = "";
  seen: { method?: string; path?: string; headers: IncomingHttpHeaders; body: string }[] = [];
  status = 200;
  headers: Record<string, string> = { "content-type": "application/json" };
  body = JSON.stringify({ type: "message", content: [{ type: "text", text: "ok from 9router" }] });

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        this.seen.push({
          method: req.method,
          path: req.url,
          headers: req.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        res.writeHead(this.status, this.headers);
        res.end(this.body);
      });
    });
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", () => resolve()));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

/** POST with the raw path (`fetch` normalizes `..` before sending). */
function rawRequest(
  base: string,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number }> {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: url.hostname, port: url.port, method: "POST", path, headers: { host: url.host, ...headers } },
      (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode ?? 0 }));
      },
    );
    req.on("error", reject);
    req.end("{}");
  });
}

class MemKeys {
  constructor(public value: string | null = NINE_KEY) {}
  read(): string | null {
    return this.value;
  }
  exists(): boolean {
    return this.value !== null;
  }
  write(): void {}
  remove(): void {}
}

let gateway: FakeGateway;
let relay: GatewayRelay;
let dir: string;

beforeEach(async () => {
  gateway = new FakeGateway();
  await gateway.start();
  relay = new GatewayRelay(() => 1_700_000_000_000);
  dir = mkdtempSync(join(tmpdir(), "nine-provider-"));
});
afterEach(async () => {
  await relay.stop();
  await gateway.stop();
  rmSync(dir, { recursive: true, force: true });
});

function spec(over: Partial<NineRouterBackendSpec> = {}): NineRouterBackendSpec {
  return {
    id: "nine",
    kind: "ninerouter",
    baseUrl: gateway.url,
    model: "cc/claude-sonnet-5",
    keyRef: "keychain:9router",
    capabilities: {},
    classes: ["assistant-turn", "aux-no-tools"],
    lastResort: false,
    lastResortWaitMinutes: 15,
    ...over,
  };
}

describe("GatewayRelay", () => {
  it("Given an open session, When the child calls /v1/messages with the run token, Then 9router receives the real key and the response comes back whole", async () => {
    const session = await relay.open({ baseUrl: gateway.url, apiKey: NINE_KEY });

    const response = await fetch(`${session.url}/v1/messages?beta=true`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${session.token}`,
        "content-type": "application/json",
        "anthropic-beta": "x",
      },
      body: JSON.stringify({ model: "m", messages: [] }),
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toContain("ok from 9router");
    expect(gateway.seen).toHaveLength(1);
    expect(gateway.seen[0]).toMatchObject({ method: "POST", path: "/v1/messages?beta=true" });
    expect(gateway.seen[0]?.headers.authorization).toBe(`Bearer ${NINE_KEY}`);
    expect(gateway.seen[0]?.headers["anthropic-beta"]).toBe("x");
    expect(gateway.seen[0]?.body).toBe(JSON.stringify({ model: "m", messages: [] }));
    expect(session.failure()).toBeNull();
  });

  it("Given a wrong token or an already closed session, When called, Then 401 without touching 9router", async () => {
    const session = await relay.open({ baseUrl: gateway.url, apiKey: NINE_KEY });
    session.close();

    for (const token of ["outro", session.token]) {
      const response = await fetch(`${session.url}/v1/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: "{}",
      });
      expect(response.status).toBe(401);
    }
    expect(gateway.seen).toHaveLength(0);
    expect(relay.openSessions()).toBe(0);
  });

  it("Given a route other than POST /v1/messages, When called, Then 404 without touching 9router", async () => {
    const session = await relay.open({ baseUrl: gateway.url, apiKey: NINE_KEY });

    const models = await fetch(`${session.url}/v1/models`, {
      headers: { authorization: `Bearer ${session.token}` },
    });
    const keys = await fetch(`${session.url}/api/keys`, {
      method: "POST",
      headers: { authorization: `Bearer ${session.token}` },
      body: "{}",
    });

    expect(models.status).toBe(404);
    expect(keys.status).toBe(404);
    expect(gateway.seen).toHaveLength(0);
  });

  it("Given a good response or a 500 from 9router, When relayed, Then it does not send x-should-retry (claude decides as usual)", async () => {
    const session = await relay.open({ baseUrl: gateway.url, apiKey: NINE_KEY });
    const call = () =>
      fetch(`${session.url}/v1/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${session.token}` },
        body: "{}",
      });

    expect((await call()).headers.get("x-should-retry")).toBeNull();
    gateway.status = 500;
    expect((await call()).headers.get("x-should-retry")).toBeNull();
  });

  it("Given paths with `..` or encoded dots, When called with the right token, Then 404 without touching 9router", async () => {
    const session = await relay.open({ baseUrl: gateway.url, apiKey: NINE_KEY });
    const auth = { authorization: `Bearer ${session.token}` };

    for (const path of [
      "/v1/messages/../../api/keys",
      "/v1/messages/%2e%2e/%2E%2E/api/keys",
      "/v1/messages/batches",
      "//evil.example/v1/messages",
    ]) {
      expect((await rawRequest(session.url, path, auth)).status, path).toBe(404);
    }
    expect((await rawRequest(session.url, "/v1/messages/count_tokens", auth)).status).toBe(200);
    expect(gateway.seen.map((seen) => seen.path)).toEqual(["/v1/messages/count_tokens"]);
  });

  it("Given a call with an Origin (browser) or another Host, When called with the right token, Then 403 without touching 9router", async () => {
    const session = await relay.open({ baseUrl: gateway.url, apiKey: NINE_KEY });
    const auth = { authorization: `Bearer ${session.token}` };

    const withOrigin = await rawRequest(session.url, "/v1/messages", {
      ...auth,
      origin: "https://evil.example",
    });
    const otherHost = await rawRequest(session.url, "/v1/messages", { ...auth, host: "evil.example" });

    expect(withOrigin.status).toBe(403);
    expect(otherHost.status).toBe(403);
    expect(gateway.seen).toHaveLength(0);
  });

  it.each([
    ["POST", "/v1/messages?beta=true", "/v1/messages?beta=true"],
    ["POST", "/v1/messages/count_tokens", "/v1/messages/count_tokens"],
    ["GET", "/v1/messages", null],
    ["POST", "/v1/messages/../models", null],
    ["POST", "/v1/messages/%2E%2E/models", null],
    ["POST", "/v1/models", null],
  ])("Given %s %s, When the relay decides, Then it relays %s", (method, raw, expected) => {
    expect(relayedPath(method, raw)).toBe(expected);
  });

  it("Given 9router returns 429 with Retry-After, When the child calls, Then the session records usage_limit with the return time and claude is told not to retry", async () => {
    gateway.status = 429;
    gateway.headers = { "content-type": "application/json", "retry-after": "120" };
    const session = await relay.open({ baseUrl: gateway.url, apiKey: NINE_KEY });

    const response = await fetch(`${session.url}/v1/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${session.token}` },
      body: "{}",
    });

    expect(response.status).toBe(429);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(session.failure()).toEqual({ failure: "usage_limit", usageLimitResetsAt: 1_700_000_120 });
  });

  it("Given 9router down, When the child calls, Then 502 without retrying and backend_unavailable", async () => {
    const session = await relay.open({ baseUrl: "http://127.0.0.1:1", apiKey: NINE_KEY });

    const response = await fetch(`${session.url}/v1/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${session.token}` },
      body: "{}",
    });

    expect(response.status).toBe(502);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(session.failure()).toEqual({ failure: "backend_unavailable" });
  });

  it("Given a gateway status, When classified, Then only the code decides", () => {
    expect(failureOfStatus(401, undefined, 0)).toEqual({ failure: "not_logged_in" });
    expect(failureOfStatus(403, undefined, 0)).toEqual({ failure: "not_logged_in" });
    expect(failureOfStatus(429, undefined, 0)).toEqual({ failure: "usage_limit" });
    expect(failureOfStatus(503, undefined, 0)).toEqual({ failure: "backend_unavailable" });
    expect(failureOfStatus(400, undefined, 0)).toBeNull();
    expect(failureOfStatus(200, undefined, 0)).toBeNull();
  });
});

describe("NineRouterProvider", () => {
  it("Given the key in the Keychain, When prepared, Then the child receives the relay, a run token, the model and its own 0700 folder, never the key", async () => {
    const provider = new NineRouterProvider(spec(), { keys: new MemKeys(), relay, providersDir: dir });

    const prepared = await provider.prepare();

    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    const env = prepared.launch.env;
    expect(Object.keys(env).sort()).toEqual([
      "ANTHROPIC_AUTH_TOKEN",
      "ANTHROPIC_BASE_URL",
      "ANTHROPIC_DEFAULT_HAIKU_MODEL",
      "ANTHROPIC_DEFAULT_OPUS_MODEL",
      "ANTHROPIC_DEFAULT_SONNET_MODEL",
      "CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS",
      "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
      "CLAUDE_CODE_SUBAGENT_MODEL",
      "CLAUDE_CONFIG_DIR",
    ]);
    expect(Object.values(env)).not.toContain(NINE_KEY);
    expect(env.ANTHROPIC_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(env.CLAUDE_CONFIG_DIR).toBe(gatewayConfigDir(dir, spec()));
    expect(statSync(env.CLAUDE_CONFIG_DIR ?? "").mode & 0o777).toBe(0o700);
    expect(prepared.launch.model).toBe("cc/claude-sonnet-5");
    expect(prepared.launch.fallbackModel).toBeNull();
    expect(relay.openSessions()).toBe(1);
    await prepared.launch.release();
    expect(relay.openSessions()).toBe(0);
  });

  it("Given the Keychain throws while reading the key, When prepared, Then backend_unavailable instead of crashing the turn", async () => {
    const keys = new MemKeys();
    keys.read = () => {
      throw new Error("Keychain travado");
    };
    const provider = new NineRouterProvider(spec(), { keys, relay, providersDir: dir });

    expect(await provider.prepare()).toEqual({ ok: false, failure: "backend_unavailable" });
  });

  it("Given the relay cannot start, When prepared, Then backend_unavailable; and the next time the relay starts", async () => {
    const listen = vi.spyOn(Server.prototype, "listen").mockImplementationOnce(function (this: Server) {
      process.nextTick(() => this.emit("error", new Error("EADDRINUSE")));
      return this;
    });
    const provider = new NineRouterProvider(spec(), { keys: new MemKeys(), relay, providersDir: dir });

    expect(await provider.prepare()).toEqual({ ok: false, failure: "backend_unavailable" });
    listen.mockRestore();
    const again = await provider.prepare();

    expect(again.ok).toBe(true);
    if (again.ok) await again.launch.release();
  });

  it("Given no 9router key, When prepared, Then not_logged_in and the doctor knows without running anything", async () => {
    const provider = new NineRouterProvider(spec(), { keys: new MemKeys(null), relay, providersDir: dir });

    expect(provider.needsLogin()).toBe(true);
    expect(await provider.prepare()).toEqual({ ok: false, failure: "not_logged_in" });
    expect(provider.capabilities).toMatchObject({ systemPrompt: "folded", anthropicServerTools: false });
  });
});

describe("queue with 9router through the single harness, end to end with the fake claude", () => {
  let fake: FakeClaudeProcess;
  let store: SqliteAgentStore;
  let clock: FakeClock;
  let cwd: string;

  beforeEach(async () => {
    fake = new FakeClaudeProcess();
    clock = new FakeClock();
    // The relay uses the same clock as the queue, so the return time of a 429 lands in the queue's future.
    await relay.stop();
    relay = new GatewayRelay(() => clock.now());
    store = new SqliteAgentStore({ path: ":memory:", clock });
    cwd = mkdtempSync(join(tmpdir(), "nine-e2e-"));
  });
  afterEach(() => {
    store.close();
    fake.cleanup();
    rmSync(cwd, { recursive: true, force: true });
  });

  function router(specs: BackendSpec[], keys = new MemKeys()) {
    return createClaudeCliRouter({
      specs: () => specs,
      state: store.backends,
      clock,
      runner: { ...fake.runnerOptions(), clock, killGraceMs: 300, runtimeDir: cwd },
      nineRouterKeychain: keys,
      providersDir: dir,
      relay,
    });
  }

  function request(): RunnerRequest {
    return {
      runId: "run-nine",
      prompt: "<owner_request>hi</owner_request>",
      sessionId: SESSION,
      resume: false,
      cwd,
      profile: buildAssistantProfile({
        home: "/home/me",
        stateDir: "/home/me/.wa-agent",
        workspaceDir: cwd,
        parentEnv: { PATH: process.env.PATH ?? "", HOME: "/home/me" },
        extraEnv: fake.env,
        model: "sonnet",
        fallbackModel: "haiku",
        allowedTools: ["mcp__wa__wa_chats_list"],
        appendSystemPrompt: "PERSONA",
      }),
      mcpConfig: { wa: { command: "/bin/wa-mcp", args: ["--profile", "assistant"], env: {} } },
      signal: new AbortController().signal,
      limits: { wallClockMs: 10_000, idleMs: 5_000, maxTurns: 3, maxBudgetUsd: null },
    };
  }

  const claudeHome: BackendSpec = {
    id: HOME_BACKEND_ID,
    kind: "claude-cli",
    configDir: null,
    classes: ["assistant-turn", "aux-no-tools"],
  };

  it("Given 9router first in the queue, When an owner turn arrives, Then the same profile runs with the 9router model and the call goes through the relay with the real key", async () => {
    const log = join(cwd, "gateway.json");
    fake.setScenario({
      steps: [ev.init(), { gatewayCall: { log } }, ev.text("ok"), ev.result({ result: "ok" })],
    });

    const result = await router([spec(), claudeHome]).run(request());

    expect(result).toMatchObject({ ok: true, backendId: "nine" });
    expect(JSON.parse(readFileSync(log, "utf8"))).toMatchObject({ status: 200 });
    expect(gateway.seen[0]?.headers.authorization).toBe(`Bearer ${NINE_KEY}`);
    expect(JSON.parse(gateway.seen[0]?.body ?? "{}")).toMatchObject({ model: "cc/claude-sonnet-5" });
    const rec = fake.record();
    expect(rec.configDir).toBe(gatewayConfigDir(dir, spec()));
    for (const flag of [
      "--append-system-prompt",
      "--strict-mcp-config",
      "--permission-prompt-tool",
      "--settings",
    ]) {
      expect(rec.argv).toContain(flag);
    }
    expect(rec.argv).not.toContain("--fallback-model");
    expect(relay.openSessions()).toBe(0);
  });

  it("Given 9router at its limit (429) and Claude free, When a turn arrives, Then the queue moves to Claude in the same turn", async () => {
    gateway.status = 429;
    gateway.headers = { "content-type": "application/json", "retry-after": "600" };
    const log = join(cwd, "gateway.json");
    const nineDir = gatewayConfigDir(dir, spec());
    fake.setScenario({
      steps: scenarios.success("claude answered").steps,
      byConfigDir: {
        [nineDir]: [
          ev.init(),
          { gatewayCall: { log } },
          ev.result({ is_error: true, result: "API Error", num_turns: 0 }),
          { exit: 1 },
        ],
      },
    });

    const result = await router([spec(), claudeHome]).run(request());

    expect(result).toMatchObject({ ok: true, backendId: HOME_BACKEND_ID, text: "claude answered" });
    expect(fake.spawns().map((s) => s.configDir)).toEqual([nineDir, null]);
    expect(store.backends.get(`ninerouter:${gateway.url}#cc/claude-sonnet-5`)?.blockReason).toBe(
      "usage_limit",
    );
  });

  it("Given 9router first with the no-images default, When the turn carries an image, Then it is skipped without a process and Claude sees the image", async () => {
    fake.setScenario(scenarios.success("claude viu"));

    const result = await router([spec(), claudeHome]).run({
      ...request(),
      images: [{ mediaType: "image/png", data: "iVBORw0KGgo=" }],
    });

    expect(result).toMatchObject({ ok: true, backendId: HOME_BACKEND_ID });
    expect(fake.spawns().map((s) => s.configDir)).toEqual([null]);
    expect(gateway.seen).toHaveLength(0);
  });

  it("Given 9router declared with images, When the turn carries an image, Then it answers through the same harness", async () => {
    const withImages = spec({ capabilities: { images: true } });
    fake.setScenario(scenarios.success("9router viu"));

    const result = await router([withImages, claudeHome]).run({
      ...request(),
      images: [{ mediaType: "image/png", data: "iVBORw0KGgo=" }],
    });

    expect(result).toMatchObject({ ok: true, backendId: "nine" });
    expect(fake.record().argv).toContain("--input-format");
  });

  it("Given 9router first in the queue, When a group turn arrives, Then it is skipped (does not serve groups) and Claude answers", async () => {
    fake.setScenario(scenarios.success("claude no grupo"));
    const group = {
      ...request(),
      profile: buildGroupProfile({
        home: "/home/me",
        stateDir: "/home/me/.wa-agent",
        parentEnv: { PATH: process.env.PATH ?? "", HOME: "/home/me" },
        extraEnv: fake.env,
        model: "sonnet",
        fallbackModel: "haiku",
        appendSystemPrompt: "PERSONA DO GRUPO",
        accountDirs: [],
        browser: false,
        list: false,
      }),
    };

    const result = await router([spec(), claudeHome]).run(group);

    expect(result).toMatchObject({ ok: true, backendId: HOME_BACKEND_ID });
    expect(fake.spawns().map((s) => s.configDir)).toEqual([null]);
  });
  it("Given the 9router Keychain throws, When a turn arrives, Then the queue moves on to Claude in the same turn", async () => {
    fake.setScenario(scenarios.success("claude"));
    const keys = new MemKeys();
    keys.read = () => {
      throw new Error("Keychain travado");
    };

    const result = await router([spec(), claudeHome], keys).run(request());

    expect(result).toMatchObject({ ok: true, backendId: HOME_BACKEND_ID });
    expect(fake.spawns().map((s) => s.configDir)).toEqual([null]);
  });
  it("Given 9router answers and claude computes the cost from the Anthropic table, When the turn ends, Then the cost does not count toward the daily cap", async () => {
    fake.setScenario(scenarios.success("ok from 9router", 0.5));

    const result = await router([spec(), claudeHome]).run(request());

    expect(result).toMatchObject({ ok: true, backendId: "nine", costUsdDelta: 0 });
  });

  it("Given the Claude account answers, When the turn ends, Then the cost counts as usual", async () => {
    fake.setScenario(scenarios.success("ok from claude", 0.5));

    const result = await router([claudeHome]).run(request());

    expect(result).toMatchObject({ ok: true, backendId: HOME_BACKEND_ID, costUsdDelta: 0.5 });
  });
});
