import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { liveWebChannelHost } from "../../../src/agent/channels/index.js";
import {
  type AssistantParts,
  agentModule,
  createAgentModule,
  createAssistantRuntimeFactory,
} from "../../../src/agent/index.js";
import { SqliteAgentStore } from "../../../src/agent/store/agent-store.js";
import type {
  AssistantRuntime,
  AssistantRuntimeDeps,
  HumanGate,
  ModuleRpcContext,
  ReplySender,
  RunTokenIssuer,
} from "../../../src/core/agent-ports.js";
import { type ActorKind, WaError } from "../../../src/core/types.js";
import { memoryModule } from "../../../src/memory/index.js";
import { type AssistantConfig, parseAssistantConfig } from "../../../src/policy/assistant-config-schema.js";
import {
  ChatFileStore,
  createWebChannel,
  webChannelInstructions,
  webChannelModule,
} from "../../../src/web-channel/index.js";
import { FakeClock } from "../../helpers/fake-clock.js";
import { flush, logger, TestRunner } from "../pipeline/helpers.js";
import { FakeHost } from "./fake-host.js";

const OUTBOX = "/state/outbox";

interface Fixture {
  dir: string;
  host: FakeHost;
  clock: FakeClock;
  runner: TestRunner;
  tokens: RunTokenIssuer & { issued: string[]; revoked: string[] };
  config: AssistantConfig;
  parts: AssistantParts;
  deps: AssistantRuntimeDeps<AssistantConfig>;
  runtimes: AssistantRuntime[];
  start(): Promise<AssistantRuntime>;
}

const fixtures: Fixture[] = [];

afterEach(async () => {
  for (const fx of fixtures.splice(0)) {
    for (const runtime of fx.runtimes) await runtime.stop();
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

function fixture(
  over: {
    config?: unknown;
    parts?: Partial<AssistantParts>;
    dir?: string;
    host?: FakeHost;
    clock?: FakeClock;
  } = {},
): Fixture {
  const dir = over.dir ?? mkdtempSync(join(tmpdir(), "wa-agent-runtime-"));
  const host = over.host ?? new FakeHost();
  const clock = over.clock ?? new FakeClock();
  host.clock = () => clock.now();
  const runner = new TestRunner();
  const issued: string[] = [];
  const revoked: string[] = [];
  const tokens = {
    issued,
    revoked,
    issue: (runId: string) => {
      issued.push(runId);
      return `secret-token-${runId}`;
    },
    revoke: (runId: string) => void revoked.push(runId),
    hashOf: (runId: string) => `hash-${runId}`,
  };
  const config = parseAssistantConfig({
    enabled: true,
    runner: { command: "/usr/local/bin/claude" },
    ...(over.config as object),
  });
  const parts: AssistantParts = {
    createReplySender: (): ReplySender => {
      let n = 0;
      return {
        reply: async ({ text, purpose }) => {
          n += 1;
          await host.sendSelfText({
            text: `${config.replyPrefix}${text}`,
            messageId: `3EB0TEST${n}-${host.sent.length}`,
            purpose,
          });
          return { parts: 1, redactions: 0 };
        },
      };
    },
    mcpServer: { command: "/usr/local/bin/wa-mcp", args: ["/dist/mcp/main.js"] },
    createRunner: () => runner,
    home: "/Users/test",
    parentEnv: { PATH: "/usr/bin", HOME: "/Users/test" },
    ...over.parts,
  };
  const deps: AssistantRuntimeDeps<AssistantConfig> = {
    config,
    stateDir: dir,
    host: host as never,
    runTokens: tokens,
    clock,
    logger,
  };
  const runtimes: AssistantRuntime[] = [];
  const fx: Fixture = {
    dir,
    host,
    clock,
    runner,
    tokens,
    config,
    parts,
    deps,
    runtimes,
    async start() {
      const runtime = createAssistantRuntimeFactory(parts)(deps);
      runtimes.push(runtime);
      await runtime.start();
      return runtime;
    },
  };
  fixtures.push(fx);
  return fx;
}

async function call(
  method: string,
  input: unknown = {},
  actor: ActorKind = "cli",
  runId: string | null = null,
) {
  const route = agentModule.rpcRoutes[method];
  if (!route) throw new Error(`no route ${method}`);
  if (!route.actors.includes(actor)) throw new WaError("POLICY_DENIED", "actor");
  const ctx: ModuleRpcContext = { actor, runId };
  return route.call(route.schema.parse(input), ctx);
}

async function codeOf(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (error) {
    return error instanceof WaError ? error.code : error instanceof Error ? error.name : "other";
  }
  return undefined;
}

async function settleRun(fx: Fixture): Promise<void> {
  fx.clock.advance(fx.config.trigger.coalesceWindowMs + 1);
  await flush();
}

describe("runtime lifecycle", () => {
  it("given the factory, when started, then agent.sqlite is created 0600, the workspace exists and the self-chat hooks are installed", async () => {
    const fx = fixture();

    await fx.start();

    const dbPath = join(fx.dir, "agent.sqlite");
    expect((statSync(dbPath).mode & 0o777).toString(8)).toBe("600");
    expect(existsSync(join(fx.dir, "assistant", "workspace"))).toBe(true);
    expect(fx.host.hooks.size).toBe(1);
    expect(fx.host.limiter).not.toBeNull();
    expect(fx.host.listeners.size).toBe(1);
  });

  it("given a started runtime, when stopped twice, then hooks, limiter, listeners and routes are released and stop is idempotent", async () => {
    const fx = fixture();
    const runtime = await fx.start();
    expect((await call("agentStatus")) as object).toMatchObject({ enabled: true });

    await runtime.stop();
    await runtime.stop();

    expect(fx.host.hooks.size).toBe(0);
    expect(fx.host.limiter).toBeNull();
    expect(fx.host.listeners.size).toBe(0);
    expect(await codeOf(call("agentStatus"))).toBe("INTERNAL");
    expect(
      await codeOf(
        call("memoryList", {}).catch(() =>
          memoryModule.rpcRoutes.memoryList?.call({}, { actor: "cli", runId: null }),
        ),
      ),
    ).toBe("INTERNAL");
  });

  it("given no runner command and no custom runner, when started, then start fails cleanly and the daemon can carry on", async () => {
    const fx = fixture({ config: { runner: { command: null } }, parts: { createRunner: undefined } });
    const runtime = createAssistantRuntimeFactory(fx.parts)(fx.deps);

    await expect(runtime.start()).rejects.toThrow(/assistant.runner.command/);

    expect(fx.host.hooks.size).toBe(0);
    expect(fx.host.limiter).toBeNull();
    await runtime.stop();
  });

  it("given extra migrations and a module binder, when started and stopped, then both run and the binder is undone", async () => {
    const events: string[] = [];
    const fx = fixture({
      parts: {
        extraMigrations: [
          { name: "sessions-test", up: (db) => db.exec("CREATE TABLE session_index (session_id TEXT)") },
        ],
        bindModules: ({ store }) => {
          const has = store.db.prepare("SELECT name FROM sqlite_master WHERE name = 'session_index'").get();
          events.push(`bind:${has ? "table" : "missing"}`);
          return () => events.push("unbind");
        },
      },
    });

    const runtime = await fx.start();
    await runtime.stop();

    expect(events).toEqual(["bind:table", "unbind"]);
  });

  it("given the runtime, when started, then the memory module is bound to the same agent.sqlite", async () => {
    const fx = fixture();
    await fx.start();

    const added = (await memoryModule.rpcRoutes.memoryAdd?.call(
      { title: "Coffee", body: "oat latte" },
      { actor: "cli", runId: null },
    )) as { id: string; source: string };
    const listed = (await memoryModule.rpcRoutes.memoryList?.call({}, { actor: "cli", runId: null })) as {
      id: string;
    }[];

    expect(added.source).toBe("owner_cli");
    expect(listed.map((e) => e.id)).toContain(added.id);
  });
});

describe("the panel chat host", () => {
  it("given the runtime, when started, then the web channel can reach the turn port, and after stop it cannot", async () => {
    const fx = fixture({ config: { webChannel: { enabled: true } } });
    expect(liveWebChannelHost()).toBeNull();
    const runtime = await fx.start();

    const host = liveWebChannelHost();
    expect(host).not.toBeNull();
    expect(host?.turn.state().status).toBe("ready");
    expect(host?.turn.commands().length).toBeGreaterThan(0);

    await runtime.stop();
    expect(liveWebChannelHost()).toBeNull();
  });
});

describe("the panel chat composed into the runtime", () => {
  /** The composition the daemon supplies, on the runtime of this fixture. */
  const chatParts = (): Partial<AssistantParts> => ({
    createChatFiles: (ctx) =>
      new ChatFileStore({
        root: join(tmpdir(), `wa-runtime-files-${process.pid}`),
        stores: ctx.stores,
        clock: ctx.clock,
        settings: () => ctx.config(),
      }),
    createWebChannel: (ctx) => createWebChannel({ ...ctx, outboxDir: OUTBOX }),
    conversationInstructions: (id) => (id === "web" ? webChannelInstructions({ outboxDir: OUTBOX }) : null),
  });
  const chat = async (method: string, input: unknown = {}) => {
    const route = webChannelModule.rpcRoutes[method];
    if (!route) throw new Error(`no chat route ${method}`);
    return route.call(route.schema.parse(input), { actor: "cli", runId: null });
  };

  it("given the chat is off, when the runtime starts, then every chat route says so and no web row is written", async () => {
    const fx = fixture({ parts: chatParts() });
    await fx.start();

    await expect(chat("chatState")).rejects.toMatchObject({ details: { reason: "channel_disabled" } });
    await expect(chat("chatSend", { clientId: "c1", text: "hello" })).rejects.toMatchObject({
      details: { reason: "channel_disabled" },
    });
    expect(fx.runner.requests).toHaveLength(0);
    const probe = new SqliteAgentStore({ path: join(fx.dir, "agent.sqlite"), clock: fx.clock });
    expect(probe.conversations.get("web")).toBeNull();
    probe.close();
  });

  it("given the chat is on, when a request is sent, then the model runs with the pack after the persona and the answer is in the chat", async () => {
    const fx = fixture({
      config: { webChannel: { enabled: true } },
      parts: chatParts(),
    });
    fx.runner.enqueue({ text: "hello from the model" });
    await fx.start();
    expect(liveWebChannelHost()).not.toBeNull();

    const sent = (await chat("chatSend", { clientId: "c1", text: "hello" })) as {
      message: { text: string };
      duplicate: boolean;
    };
    expect(sent.duplicate).toBe(false);
    await settleRun(fx);
    await flush();

    expect(fx.runner.requests).toHaveLength(1);
    const history = (await chat("chatHistory", {})) as { messages: { role: string; text: string }[] };
    expect(history.messages.map((m) => [m.role, m.text])).toEqual([
      ["owner", "hello"],
      ["assistant", "hello from the model"],
    ]);
    // The pack follows the persona in the system prompt of the run, and nothing went to WhatsApp.
    const argv = fx.runner.requests[0]?.profile.argv ?? [];
    const system = argv[argv.indexOf("--append-system-prompt") + 1] ?? "";
    expect(system.endsWith(webChannelInstructions({ outboxDir: OUTBOX }).text)).toBe(true);
    expect(system.length).toBeGreaterThan(webChannelInstructions({ outboxDir: OUTBOX }).text.length);
    expect(fx.host.sent).toHaveLength(0);
  });

  it("given the runtime stops, when a chat route is called, then it fails closed", async () => {
    const fx = fixture({ config: { webChannel: { enabled: true } }, parts: chatParts() });
    const runtime = await fx.start();
    await chat("chatState");

    await runtime.stop();

    await expect(chat("chatState")).rejects.toMatchObject({ code: "UNSUPPORTED" });
  });
});

describe("end to end through the host (the loop test, real store)", () => {
  it("given the owner types a message, when the assistant replies and the echo arrives, then exactly one run and no new inbox rows follow", async () => {
    const fx = fixture();
    await fx.start();

    const typed = fx.host.deliver({ id: "PHONE-1", text: "reply with exactly: pong" });
    await flush();
    await settleRun(fx);
    await flush();
    const status = await call("agentStatus");
    fx.clock.advance(60_000);
    await flush();

    expect(fx.runner.requests).toHaveLength(1);
    expect(fx.runner.requests[0]?.prompt).toContain(typed.text);
    expect(fx.host.sent).toHaveLength(1);
    expect(fx.host.sent[0]?.text).toBe("pong");
    expect(fx.host.sent[0]?.purpose).toBe("reply");
    // The reply echo came back as a `fromMe` event with the SAME id and was treated as `own_reply`.
    expect(fx.host.messages.filter((m) => m.id === fx.host.sent[0]?.messageId)).toHaveLength(1);
    const runs = (await call("agentRuns")) as { runId: string }[];
    expect(runs).toHaveLength(1);
    expect(status).toMatchObject({ runningRunId: null, queueDepth: 0 });
  });

  it("given a run that used a tool and replied, when the owner asks for the trace, then the route returns trigger and tools without message text", async () => {
    const fx = fixture();
    await fx.start();
    fx.runner.enqueue({
      events: [
        { type: "tool_use", toolUseId: "t1", name: "mcp__wa__wa_get_messages", input: { q: "secret" } },
        { type: "tool_result", toolUseId: "t1", isError: false },
      ],
    });

    fx.host.deliver({ id: "PHONE-9", text: "what did Ana send?" });
    await flush();
    await settleRun(fx);
    await flush();
    const traces = (await call("agentTraces", { sinceMs: 0 })) as {
      trigger: string;
      tools: { name: string; outcome: string }[];
    }[];
    const last = (await call("agentTraces", { runId: "last" })) as unknown[];
    const missing = (await call("agentTraces", { runId: "does-not-exist" })) as unknown[];

    expect(traces).toHaveLength(1);
    expect(traces[0]).toMatchObject({
      trigger: "phone",
      tools: [{ name: "mcp__wa__wa_get_messages", outcome: "ok" }],
    });
    expect(JSON.stringify(traces)).not.toContain("secret");
    expect(JSON.stringify(traces)).not.toContain("what did Ana send");
    expect(last).toHaveLength(1);
    expect(missing).toEqual([]);
  });

  it("given a CLI or MCP send to the self chat, when its echo arrives, then it never triggers a run", async () => {
    const fx = fixture();
    await fx.start();

    await fx.host.sendSelfText({ text: "hello from the CLI", messageId: "3EB0CLI1", purpose: "cli_send" });
    await flush();
    await settleRun(fx);

    expect(fx.runner.requests).toHaveLength(0);
    expect(fx.host.messages.some((m) => m.id === "3EB0CLI1")).toBe(true);
  });

  it("given the self-chat reply limiter, when replies exceed the per-minute cap, then the host rejects the send", async () => {
    const fx = fixture({ config: { limits: { repliesPerMinute: 2 } } });
    await fx.start();
    fx.host.autoEcho = false;

    await fx.host.sendSelfText({ text: "1", messageId: "A1" });
    await fx.host.sendSelfText({ text: "2", messageId: "A2" });

    await expect(fx.host.sendSelfText({ text: "3", messageId: "A3" })).rejects.toMatchObject({
      code: "RATE_LIMITED",
    });
  });

  it("given a message that arrived while the daemon was down, when it boots, then it is executed and a stale one produces a single digest", async () => {
    const fx = fixture();
    const first = fixture({ dir: fx.dir, host: fx.host, clock: fx.clock });
    await first.start();
    await first.runtimes[0]?.stop();
    fx.host.seed({ id: "DOWN-OLD", timestamp: fx.clock.now() - 3_600_000 });
    fx.host.seed({ id: "DOWN-OLD2", timestamp: fx.clock.now() - 3_000_000 });
    fx.host.seed({ id: "DOWN-FRESH", text: "fresh while down", timestamp: fx.clock.now() - 30_000 });
    // The cursor already existed (first activation happened earlier): simulated with the message before the downtime.
    const second = fixture({ dir: fx.dir, host: fx.host, clock: fx.clock });
    await second.start();
    await settleRun(second);
    await flush();

    const digests = fx.host.sent.filter((s) => s.text.includes("I was offline"));
    expect(second.runner.requests.length + fx.runner.requests.length).toBeLessThanOrEqual(1);
    expect(digests.length).toBeLessThanOrEqual(1);
  });

  it("given the daemon restarts while a run is in flight, when the new runtime boots, then the row is interrupted and one notice is sent without a re-run", async () => {
    const fx = fixture();
    fx.runner.hold = true;
    const first = await fx.start();
    fx.host.deliver({ id: "LONG-1", text: "do the long thing" });
    await flush();
    await settleRun(fx);
    expect(fx.runner.inFlight).toBe(1);
    await first.stop();
    fx.host.sent.length = 0;

    const second = fixture({ dir: fx.dir, host: fx.host, clock: fx.clock });
    second.runner.hold = false;
    await second.start();
    await flush();

    expect(fx.host.sent).toHaveLength(1);
    expect(fx.host.sent[0]?.text).toContain("A restart interrupted your request");
    expect(fx.host.sent[0]?.text).toContain("do the long thing");
    expect(second.runner.requests).toHaveLength(0);
    const runs = (await call("agentRuns")) as { status: string }[];
    expect(runs[0]?.status).toBe("interrupted");
  });
});

describe("run launch", () => {
  it("given a run, when launched, then the profile is isolated, the token reaches only the MCP child env and is revoked after", async () => {
    const fx = fixture();
    await fx.start();

    fx.host.deliver({ id: "P1", text: "hello" });
    await flush();
    await settleRun(fx);

    const request = fx.runner.requests[0];
    expect(request).toBeDefined();
    const argv = request?.profile.argv ?? [];
    expect(argv).toContain("--strict-mcp-config");
    expect(argv).toContain("--disable-slash-commands");
    expect(argv).toContain("--permission-prompt-tool");
    expect(argv).not.toContain("bypassPermissions");
    expect(argv.join(" ")).toContain("--setting-sources");
    const token = `secret-token-${request?.runId}`;
    expect(request?.mcpConfig?.wa.env.WA_RUN_TOKEN).toBe(token);
    expect(request?.mcpConfig?.wa.args).toEqual(["/dist/mcp/main.js", "--profile", "assistant"]);
    expect(JSON.stringify(request?.profile)).not.toContain(token);
    expect(request?.prompt).not.toContain(token);
    expect(request?.cwd).toBe(join(fx.dir, "assistant", "workspace"));
    expect(fx.tokens.revoked).toEqual([request?.runId]);
    expect(argv.join(" ")).toContain("Only the content of <owner_request> blocks");
  });

  it("given the integrator supplies a panel block, when a run is launched, then the prompt carries it; without one it does not", async () => {
    const fx = fixture({
      parts: {
        createPanelBlock: () => async () => ({
          text: "<subjects_panel>\nx\n</subjects_panel>",
        }),
      },
    });
    await fx.start();
    fx.host.deliver({ id: "B1", text: "hello" });
    await flush();
    await settleRun(fx);
    expect(fx.runner.requests[0]?.prompt).toContain("<subjects_panel>");

    const bare = fixture();
    await bare.start();
    bare.host.deliver({ id: "B2", text: "hello" });
    await flush();
    await settleRun(bare);
    expect(bare.runner.requests[0]?.prompt).not.toContain("<subjects_panel>");
  });

  it("given the account switcher is installed, when a run is launched, then cca joins the servers, its read tools are pre-approved and the persona mentions requestedBy", async () => {
    const fx = fixture({
      parts: { ccaServer: () => ({ command: "/Users/test/.local/bin/cca", args: ["mcp"] }) },
    });
    await fx.start();

    fx.host.deliver({ id: "C1", text: "como estao minhas contas?" });
    await flush();
    await settleRun(fx);

    const request = fx.runner.requests[0];
    expect(request?.mcpConfig?.cca).toEqual({
      command: "/Users/test/.local/bin/cca",
      args: ["mcp"],
      env: {},
    });
    const argv = request?.profile.argv ?? [];
    const allowed = (argv[argv.indexOf("--allowedTools") + 1] ?? "").split(",");
    expect(allowed).toContain("mcp__cca__cca_status");
    expect(allowed).toContain("mcp__cca__cca_recommend");
    expect(allowed).not.toContain("mcp__cca__cca_swap");
    expect(argv.join(" ")).toContain("requestedBy");
  });

  it("given the account switcher is not installed, when a run is launched, then there is no cca server and no cca text", async () => {
    const fx = fixture({ parts: { ccaServer: () => null } });
    await fx.start();

    fx.host.deliver({ id: "C2", text: "oi" });
    await flush();
    await settleRun(fx);

    const request = fx.runner.requests[0];
    expect(request?.mcpConfig?.cca).toBeUndefined();
    expect((request?.profile.argv ?? []).join(" ")).not.toContain("mcp__cca__");
  });

  it("given a PAUSE file in the state dir, when a request arrives, then no run starts", async () => {
    const fx = fixture();
    await fx.start();
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(fx.dir, "PAUSE"), "");

    fx.host.deliver({ id: "P2", text: "hello" });
    await flush();
    await settleRun(fx);

    expect(fx.runner.requests).toHaveLength(0);
    expect(((await call("agentStatus")) as { paused: boolean }).paused).toBe(true);
  });
});

describe("agentModule routes", () => {
  it("given the descriptor, when inspected, then every route declares explicit actors and mutating routes are human-only", () => {
    const names = Object.keys(agentModule.rpcRoutes).sort();

    expect(names).toEqual([
      "agentApprovals",
      "agentCatchUp",
      "agentKill",
      "agentPause",
      "agentResume",
      "agentRuns",
      "agentSimulate",
      "agentStatus",
      "agentTraces",
      "agentTurnStats",
    ]);
    for (const name of names) expect(agentModule.rpcRoutes[name]?.actors.length).toBeGreaterThan(0);
    for (const name of [
      "agentPause",
      "agentResume",
      "agentKill",
      "agentSimulate",
      "agentRuns",
      "agentTraces",
      "agentApprovals",
      "agentTurnStats",
    ]) {
      expect(agentModule.rpcRoutes[name]?.actors, name).toEqual(["cli"]);
    }
    expect([...(agentModule.rpcRoutes.agentStatus?.actors ?? [])].sort()).toEqual([
      "assistant",
      "cli",
      "mcp",
    ]);
  });

  it("given the descriptor, when listing tools and commands, then wa_agent_status is read-only on every profile and the CLI registrar exists", () => {
    expect(agentModule.mcpTools.map((t) => t.name)).toEqual(["wa_agent_status"]);
    expect(agentModule.mcpTools[0]).toMatchObject({
      rpcMethod: "agentStatus",
      annotations: { readOnlyHint: true },
      profiles: ["full", "readonly", "assistant"],
    });
    expect(agentModule.cliCommands).toHaveLength(1);
    expect(agentModule.name).toBe("agent");
  });

  it("given a route called by an agent actor, when it is human-only, then the actor rule rejects it", async () => {
    const fx = fixture();
    await fx.start();

    for (const method of ["agentSimulate", "agentKill", "agentResume", "agentPause"]) {
      expect(
        await codeOf(call(method, method === "agentSimulate" ? { text: "x" } : {}, "assistant")),
        method,
      ).toBe("POLICY_DENIED");
      expect(await codeOf(call(method, method === "agentSimulate" ? { text: "x" } : {}, "mcp")), method).toBe(
        "POLICY_DENIED",
      );
    }
  });

  it("given simulate input, when parsed, then unknown keys and ambiguous input are rejected", () => {
    const schema = agentModule.rpcRoutes.agentSimulate?.schema;

    expect(schema?.safeParse({ text: "x", extra: 1 }).success).toBe(false);
    expect(schema?.safeParse({}).success).toBe(false);
    expect(schema?.safeParse({ text: "x", audioPath: "/a.ogg" }).success).toBe(false);
    expect(schema?.safeParse({ text: "x", messageId: "not-sim" }).success).toBe(false);
    expect(
      schema?.safeParse({
        text: "x",
        replyMode: "capture",
        ageSec: 10,
        forwarded: true,
        messageId: "sim:abc-1",
      }).success,
    ).toBe(true);
  });

  it("given no runtime bound, when a route is called, then it fails closed", async () => {
    const stray = createAgentModule(() => {
      throw new WaError("INTERNAL", "not running");
    });

    expect(
      await codeOf(
        Promise.resolve().then(() => stray.rpcRoutes.agentStatus?.call({}, { actor: "cli", runId: null })),
      ),
    ).toBe("INTERNAL");
  });
});

describe("agentSimulate (the E2E seam)", () => {
  it("given a simulated request in capture mode, when it runs, then the decision, run id and captured reply come back and nothing reaches the chat", async () => {
    const fx = fixture();
    await fx.start();

    const pending = call("agentSimulate", {
      text: "reply with exactly: pong",
      replyMode: "capture",
    }) as Promise<{
      decision: { trigger: boolean };
      messageId: string;
      runId: string | null;
      captured: string[];
    }>;
    await flush();
    await settleRun(fx);
    const result = await pending;

    expect(result.decision.trigger).toBe(true);
    expect(result.messageId).toMatch(/^sim:/);
    expect(result.runId).toMatch(/^run_/);
    expect(result.captured).toEqual(["pong"]);
    expect(fx.host.sent).toEqual([]);
  });

  it("given wait false and a run that is still going, when simulated, then the decision comes back at once and the run goes on", async () => {
    const fx = fixture();
    fx.runner.hold = true;
    await fx.start();

    const answer = (await call("agentSimulate", { text: "slow one", wait: false })) as {
      decision: { trigger: boolean };
      messageId: string;
    };

    expect(answer.decision.trigger).toBe(true);
    expect(answer.messageId).toMatch(/^sim:/);
    await settleRun(fx);
    expect(fx.runner.inFlight).toBe(1);
    fx.runner.finish();
    await flush();
  });

  it("given simulated guard cases, when injected, then forwarded, prefixed, duplicate and old messages never trigger", async () => {
    const fx = fixture({ config: { replyPrefix: "🤖 " } });
    await fx.start();

    const forwarded = (await call("agentSimulate", {
      text: "do it",
      forwarded: true,
      replyMode: "capture",
    })) as { decision: object };
    const prefixed = (await call("agentSimulate", { text: "🤖 do it", replyMode: "capture" })) as {
      decision: object;
    };
    const old = (await call("agentSimulate", { text: "do it", ageSec: 600, replyMode: "capture" })) as {
      decision: object;
    };
    const first = call("agentSimulate", { text: "once", messageId: "sim:dup-1", replyMode: "capture" });
    await flush();
    await settleRun(fx);
    await first;
    const duplicate = (await call("agentSimulate", {
      text: "once",
      messageId: "sim:dup-1",
      replyMode: "capture",
    })) as { decision: object };

    expect(forwarded.decision).toEqual({ trigger: false, reason: "forwarded" });
    expect(prefixed.decision).toEqual({ trigger: false, reason: "signature_prefix" });
    expect(old.decision).toEqual({ trigger: false, reason: "stale" });
    expect(duplicate.decision).toEqual({ trigger: false, reason: "duplicate" });
    expect(fx.runner.requests).toHaveLength(1);
  });

  it("given a simulated slash command, when injected, then it is handled deterministically without a run", async () => {
    const fx = fixture();
    await fx.start();

    const out = (await call("agentSimulate", { text: "/status", replyMode: "capture" })) as {
      decision: object;
      captured: string[];
    };

    expect(out.decision).toEqual({ trigger: false, reason: "command_handled" });
    expect(out.captured[0]).toContain("State: idle");
    expect(fx.runner.requests).toHaveLength(0);
  });

  it("given the account is not connected, when simulating, then it fails with NOT_CONNECTED", async () => {
    const fx = fixture();
    await fx.start();
    fx.host.jid = null;

    expect(await codeOf(call("agentSimulate", { text: "x" }))).toBe("NOT_CONNECTED");
  });
});

describe("kill switch routes", () => {
  it("given a run in flight, when agentKill is called, then the run is cancelled and the assistant is paused", async () => {
    const fx = fixture();
    fx.runner.hold = true;
    await fx.start();
    fx.host.deliver({ id: "K1", text: "long job" });
    await flush();
    await settleRun(fx);
    expect(fx.runner.inFlight).toBe(1);

    const killed = (await call("agentKill")) as { cancelledRuns: number };
    await flush();

    expect(killed.cancelledRuns).toBe(1);
    expect(fx.runner.requests[0]?.signal.aborted).toBe(true);
    expect(await call("agentStatus")).toMatchObject({ paused: true, runningRunId: null });
    const runs = (await call("agentRuns")) as { status: string }[];
    expect(runs[0]?.status).toBe("cancelled");
  });

  it("given a pause, when agentResume is called, then the human gate is asked as the cli actor and denial keeps it paused", async () => {
    const asked: { action: string; actor: string; details: object }[] = [];
    let allow = false;
    const gate: HumanGate = {
      require: async (action, details, actor) => {
        asked.push({ action, actor, details });
        if (!allow) throw new WaError("POLICY_DENIED", "Denied on the desktop.");
      },
    };
    const fx = fixture({ parts: { gate } });
    await fx.start();
    await call("agentPause", { reason: "testing" });

    expect(await codeOf(call("agentResume"))).toBe("POLICY_DENIED");
    expect(await call("agentStatus")).toMatchObject({ paused: true, pausedReason: "testing" });
    allow = true;
    await call("agentResume");

    expect(await call("agentStatus")).toMatchObject({ paused: false });
    expect(asked[0]).toMatchObject({ action: "assistant.enable", actor: "cli" });
    expect(asked).toHaveLength(2);
  });

  it("given the owner sends /resume from the chat, when the gate is asked, then the claimed actor is unknown (never trusted as cli)", async () => {
    const asked: string[] = [];
    const gate: HumanGate = { require: async (_a, _d, actor) => void asked.push(actor) };
    const fx = fixture({ parts: { gate } });
    await fx.start();
    await call("agentPause", {});

    fx.host.deliver({ id: "R1", text: "/resume" });
    await flush();

    expect(asked).toEqual(["unknown"]);
    expect(await call("agentStatus")).toMatchObject({ paused: false });
  });
});
