import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { DaemonClient } from "../../src/client/daemon-client.js";
import type {
  AssistantRuntime,
  AssistantRuntimeDeps,
  AssistantRuntimeFactory,
  RunTokenIssuer,
} from "../../src/core/agent-ports.js";
import { approvedConfigPath, saveApprovedConfig } from "../../src/daemon/approved-config.js";
import {
  loadAssistantConfig,
  loadDaemonConfig,
  savePolicyConfig,
  updatePolicyConfig,
} from "../../src/daemon/config.js";
import { type DaemonHandle, startDaemon } from "../../src/daemon/main.js";
import { resolveDaemonPaths } from "../../src/daemon/paths.js";
import { RunTokenRegistry } from "../../src/daemon/run-tokens.js";
import type { AssistantConfig } from "../../src/policy/index.js";
import { currentActor } from "../../src/service/actor-context.js";
import { noopLogger } from "../../src/service/ports.js";
import { SqliteStore } from "../../src/store/sqlite-store.js";
import { FakeDriver } from "../helpers/fake-driver.js";
import { approvingPresence } from "../helpers/presence.js";

let home: string;
let daemon: DaemonHandle | undefined;

function newHome(): string {
  home = mkdtempSync(join(tmpdir(), "wa-"));
  return home;
}
afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
  if (home) rmSync(home, { recursive: true, force: true });
});

function call(
  socketPath: string,
  path: string,
  headers: Record<string, string>,
  input: unknown = {},
): Promise<{
  status: number;
  json: { ok: boolean; data?: unknown; error?: { code: string; details?: Record<string, unknown> } };
}> {
  const body = JSON.stringify({ input });
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath,
        path,
        method: "POST",
        headers: { "content-length": Buffer.byteLength(body), ...headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString("utf8")) }),
        );
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

function writeConfig(assistant: unknown): void {
  writeFileSync(join(home, "config.json"), JSON.stringify({ assistant }));
}

interface Probe {
  deps?: AssistantRuntimeDeps<AssistantConfig>;
  events: string[];
  factory: AssistantRuntimeFactory<AssistantConfig>;
}

/** Test runtime: exposes one route per actor rule and records the lifecycle. */
function probe(options: { failStart?: boolean } = {}): Probe {
  const p: Probe = {
    events: [],
    factory: (deps) => {
      p.deps = deps;
      p.events.push("create");
      const runtime: AssistantRuntime = {
        module: {
          name: "probe",
          rpcRoutes: {
            probeAgent: {
              schema: z.object({ n: z.number().optional() }),
              actors: ["cli", "assistant"],
              call: async (_input, ctx) => ({ actor: ctx.actor, runId: ctx.runId, seen: currentActor() }),
            },
            probeHuman: { schema: z.object({}), actors: ["cli"], call: async () => ({ ok: true }) },
          },
          adminRoutes: { "probe-admin": { call: async (ctx) => ({ actor: ctx.actor }) } },
          mcpTools: [],
          cliCommands: [],
        },
        start: async () => {
          p.events.push("start");
          if (options.failStart) throw new Error("start failed");
        },
        stop: async () => {
          p.events.push("stop");
        },
      };
      return runtime;
    },
  };
  return p;
}

async function boot(factory?: AssistantRuntimeFactory<AssistantConfig>, driver = new FakeDriver()) {
  // The test's config.json is already the approved baseline: a custom factory has to exist before the server
  // (the module's routes are registered at creation), and an escalation starts strict.
  const paths = resolveDaemonPaths({ homeDir: home });
  const loaded = await loadDaemonConfig(paths);
  await saveApprovedConfig(approvedConfigPath(home), { policy: loaded.policy, assistant: loaded.assistant });
  daemon = await startDaemon({
    homeDir: home,
    driver,
    store: new SqliteStore(":memory:"),
    logger: noopLogger,
    humanPresence: approvingPresence(),
    macDialog: true,
    assistantRuntimeFactory: factory,
  });
  // A config that is born enabled with no approved baseline is an escalation: startup does not wait, the request is asynchronous.
  await daemon.whenEscalationSettled();
  return { daemon, driver };
}

describe("RunTokenRegistry", () => {
  it("given an issued token, when verifying, then it maps to its run and a revoked or unknown token does not", () => {
    const registry = new RunTokenRegistry();
    const issuer: RunTokenIssuer = registry;
    const token = issuer.issue("run-1");
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(registry.verify(token)).toBe("run-1");
    expect(registry.verify(`${token}0`)).toBeNull();
    expect(registry.verify("")).toBeNull();
    expect(issuer.hashOf("run-1")).toMatch(/^[0-9a-f]{64}$/);
    expect(issuer.hashOf("run-1")).not.toBe(token);
    issuer.revoke("run-1");
    expect(registry.verify(token)).toBeNull();
  });
});

describe("actor assistant over the daemon socket", () => {
  it("given no run token, when calling as assistant, then it is rejected with POLICY_DENIED", async () => {
    newHome();
    const p = probe();
    writeConfig({ enabled: true });
    const { daemon: d } = await boot(p.factory);
    const res = await call(d.paths.socketPath, "/rpc/status", { "x-wa-actor": "assistant" });
    expect(res.status).toBe(403);
    expect(res.json.error?.code).toBe("POLICY_DENIED");
    const bad = await call(d.paths.socketPath, "/rpc/status", {
      "x-wa-actor": "assistant",
      "x-wa-run-token": "f".repeat(64),
    });
    expect(bad.status).toBe(403);
  });

  it("given a valid run token, when calling a module route, then the actor is assistant with its run id", async () => {
    newHome();
    const p = probe();
    writeConfig({ enabled: true });
    const { daemon: d } = await boot(p.factory);
    const token = p.deps?.runTokens.issue("run-42") ?? "";
    const res = await call(
      d.paths.socketPath,
      "/rpc/probeAgent",
      { "x-wa-actor": "assistant", "x-wa-run-token": token },
      { n: 1 },
    );
    expect(res.json).toMatchObject({
      ok: true,
      data: { actor: "assistant", runId: "run-42", seen: "assistant" },
    });
    p.deps?.runTokens.revoke("run-42");
    const after = await call(d.paths.socketPath, "/rpc/probeAgent", {
      "x-wa-actor": "assistant",
      "x-wa-run-token": token,
    });
    expect(after.status).toBe(403);
  });

  it("given a valid token, when calling a human-only WaApi action, then it is denied like mcp and nothing happens", async () => {
    newHome();
    const p = probe();
    writeConfig({ enabled: true });
    const { daemon: d, driver } = await boot(p.factory);
    const token = p.deps?.runTokens.issue("run-7") ?? "";
    const res = await call(d.paths.socketPath, "/rpc/logout", {
      "x-wa-actor": "assistant",
      "x-wa-run-token": token,
    });
    expect(res.status).toBe(403);
    expect(res.json.error?.details?.reason).toBe("human_only_action");
    expect(driver.callsTo("logout")).toHaveLength(0);
    const audit = d.service.listAudit({ limit: 5 });
    expect((await audit).find((a) => a.action === "logout")).toMatchObject({
      actor: "assistant",
      outcome: "denied",
    });
  });

  it("given the actor rules of a module route, when other actors call it, then they get POLICY_DENIED", async () => {
    newHome();
    const p = probe();
    writeConfig({ enabled: true });
    const { daemon: d } = await boot(p.factory);
    const sock = d.paths.socketPath;
    expect((await call(sock, "/rpc/probeHuman", { "x-wa-actor": "mcp" })).status).toBe(403);
    expect((await call(sock, "/rpc/probeHuman", {})).status).toBe(403);
    expect((await call(sock, "/rpc/probeHuman", { "x-wa-actor": "cli" })).json.ok).toBe(true);
    expect((await call(sock, "/rpc/probeAgent", { "x-wa-actor": "mcp" })).status).toBe(403);
    expect((await call(sock, "/rpc/doesNotExist", { "x-wa-actor": "cli" })).status).toBe(404);
  });

  it("given a module admin route, when called, then only the cli actor may", async () => {
    newHome();
    const p = probe();
    writeConfig({ enabled: true });
    const { daemon: d } = await boot(p.factory);
    expect(
      (await call(d.paths.socketPath, "/admin/probe-admin", { "x-wa-actor": "cli" })).json,
    ).toMatchObject({
      ok: true,
      data: { actor: "cli" },
    });
    expect((await call(d.paths.socketPath, "/admin/probe-admin", { "x-wa-actor": "mcp" })).status).toBe(403);
  });

  it("given the client with actor assistant, when built without a token, then it refuses; with one it sends the header", async () => {
    newHome();
    expect(() => new DaemonClient({ homeDir: home, actor: "assistant" })).toThrow(/run token/);
    const p = probe();
    writeConfig({ enabled: true });
    await boot(p.factory);
    const token = p.deps?.runTokens.issue("run-9") ?? "";
    const client = new DaemonClient({ homeDir: home, actor: "assistant", runToken: token });
    expect(await client.callModule("probeAgent", {})).toMatchObject({ actor: "assistant", runId: "run-9" });
  });
});

describe("daemon composition of the assistant", () => {
  it("given no assistant config, when starting, then it behaves as before: no runtime and the factory is never called", async () => {
    newHome();
    const p = probe();
    const { daemon: d } = await boot(p.factory);
    expect(d.assistant).toBeNull();
    expect(p.events).toEqual([]);
    const status = await call(d.paths.socketPath, "/rpc/status", { "x-wa-actor": "cli" });
    expect(status.json.ok).toBe(true);
    expect((await call(d.paths.socketPath, "/rpc/probeAgent", { "x-wa-actor": "cli" })).status).toBe(404);
  });

  it("given assistant.enabled, when starting and stopping, then the runtime is created, started and stopped before the service", async () => {
    newHome();
    const p = probe();
    writeConfig({ enabled: true });
    const { daemon: d, driver } = await boot(p.factory);
    expect(d.assistant).not.toBeNull();
    expect(p.events).toEqual(["create", "start"]);
    await d.stop();
    daemon = undefined;
    expect(p.events).toEqual(["create", "start", "stop"]);
    expect(driver.callsTo("stop")).toHaveLength(1);
  });

  it("given assistant.enabled and no custom factory, when starting, then the real composition boots and stops cleanly", async () => {
    newHome();
    writeConfig({ enabled: true });
    const { daemon: d } = await boot(undefined);
    expect(d.assistant).not.toBeNull();
    expect((await call(d.paths.socketPath, "/rpc/status", { "x-wa-actor": "cli" })).json.ok).toBe(true);
    expect((await call(d.paths.socketPath, "/rpc/agentStatus", { "x-wa-actor": "cli" })).json.ok).toBe(true);
  });

  it("given a runtime whose start fails, when starting, then the failure is isolated and WhatsApp keeps working", async () => {
    newHome();
    const p = probe({ failStart: true });
    writeConfig({ enabled: true });
    const { daemon: d, driver } = await boot(p.factory);
    expect(driver.callsTo("start")).toHaveLength(1);
    expect(p.events).toEqual(["create", "start", "stop"]);
    expect((await call(d.paths.socketPath, "/rpc/status", { "x-wa-actor": "cli" })).json.ok).toBe(true);
  });

  it("given a factory that throws, when starting, then the daemon starts without the assistant", async () => {
    newHome();
    writeConfig({ enabled: true });
    const { daemon: d } = await boot(() => {
      throw new Error("cannot build");
    });
    expect(d.assistant).toBeNull();
  });
});

describe("assistant key in config.json", () => {
  it("given an assistant key with valid values, when loading, then it is accepted with defaults for the rest", async () => {
    newHome();
    writeConfig({ enabled: true, runner: { model: "opus" }, limits: { runsPerHour: 3 } });
    const config = await loadAssistantConfig(resolveDaemonPaths({ homeDir: home }));
    expect(config.enabled).toBe(true);
    expect(config.runner.model).toBe("opus");
    expect(config.runner.maxTurns).toBe(250);
    expect(config.runner.maxBudgetUsdPerRun).toBeNull();
    expect(config.limits).toMatchObject({ runsPerHour: 3, dailyBudgetUsd: 5 });
    expect(config.audio.transcriber.timeoutSec).toBe(900);
  });

  it("given no assistant key, when loading, then the assistant is disabled", async () => {
    newHome();
    const loaded = await loadDaemonConfig(resolveDaemonPaths({ homeDir: home }));
    expect(loaded.assistant.enabled).toBe(false);
    expect(loaded.assistant.replyPrefix).toBe("");
  });

  it("given an unknown key inside assistant (at any depth), when loading, then it is rejected naming the path", async () => {
    newHome();
    const paths = resolveDaemonPaths({ homeDir: home });
    writeConfig({ enabld: true });
    await expect(loadAssistantConfig(paths)).rejects.toThrow(/assistant.*enabld/);
    writeConfig({ runner: { allowBahs: true } });
    await expect(loadAssistantConfig(paths)).rejects.toThrow(/assistant\.runner.*allowBahs/);
    writeConfig({ limits: { runsPerHour: 0 } });
    await expect(loadAssistantConfig(paths)).rejects.toThrow(/assistant\.limits\.runsPerHour/);
  });

  it("given an unknown top-level key next to assistant, when loading, then it is still rejected", async () => {
    newHome();
    writeFileSync(join(home, "config.json"), JSON.stringify({ assistant: {}, assistent: {} }));
    await expect(loadDaemonConfig(resolveDaemonPaths({ homeDir: home }))).rejects.toThrow(/assistent/);
  });

  it("given a config with an assistant key, when the policy is saved, then the assistant key is preserved", async () => {
    newHome();
    const paths = resolveDaemonPaths({ homeDir: home });
    writeConfig({ enabled: true, runner: { model: "opus" } });
    await updatePolicyConfig(paths, { mode: "draft" });
    const onDisk = JSON.parse(readFileSync(paths.configPath, "utf8")) as Record<string, unknown>;
    expect(onDisk.assistant).toEqual({ enabled: true, runner: { model: "opus" } });
    expect((onDisk.policy as { mode: string }).mode).toBe("draft");
    await savePolicyConfig(paths, (await loadDaemonConfig(paths)).policy);
    expect(
      (JSON.parse(readFileSync(paths.configPath, "utf8")) as Record<string, unknown>).assistant,
    ).toBeDefined();
  });
});
