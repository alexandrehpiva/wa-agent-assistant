/**
 * The owner's view of the last-resort fallback, end to end: pipeline, `BackendRouter`, `SpawnClaudeRunner` and the
 * fake claude. The notice says when the reply came from the fallback and when Claude is back.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type BackendRouter, createClaudeCliRouter } from "../../../src/agent/backends/index.js";
import { GatewayRelay } from "../../../src/agent/providers/gateway-relay.js";
import { gatewayConfigDir } from "../../../src/agent/providers/ninerouter-provider.js";
import { buildAssistantProfile } from "../../../src/agent/runner/launch-profile.js";
import { isNineRouterBackend } from "../../../src/policy/assistant-config-schema.js";
import { FakeClaudeProcess, scenarios } from "../../helpers/fake-claude-runner.js";
import { candidate, createHarness, type Harness, SELF_JID } from "./helpers.js";

const HOUR = 3_600_000;

let fake: FakeClaudeProcess;
let root: string;
let relay: GatewayRelay;

beforeEach(() => {
  fake = new FakeClaudeProcess();
  root = mkdtempSync(join(tmpdir(), "last-resort-pipeline-"));
  for (const dir of ["workspace", "runtime", "providers"]) mkdirSync(join(root, dir));
});
afterEach(async () => {
  await relay.stop();
  fake.cleanup();
  rmSync(root, { recursive: true, force: true });
});

function harness(): { h: Harness; grokDir: string } {
  let router: BackendRouter | null = null;
  const h = createHarness({
    config: {
      backends: [
        { id: "claude-1" },
        { id: "grok", kind: "ninerouter", model: "bzl/grok-4.3", lastResort: true },
      ],
    },
    deps: {
      runner: { run: (req) => (router as BackendRouter).run(req) },
      workspaceDir: join(root, "workspace"),
      buildLaunch: () => ({
        profile: buildAssistantProfile({
          home: "/home/owner",
          stateDir: "/home/owner/.wa-agent",
          workspaceDir: join(root, "workspace"),
          parentEnv: { PATH: process.env.PATH ?? "", HOME: "/home/owner" },
          extraEnv: fake.env,
          model: "sonnet",
          allowedTools: ["mcp__wa__wa_chats_list"],
        }),
        mcpConfig: { wa: { command: "/bin/wa-mcp", args: [], env: {} } },
      }),
    },
  });
  relay = new GatewayRelay(() => h.clock.now());
  router = createClaudeCliRouter({
    specs: () => h.config.backends,
    state: h.store.backends,
    clock: h.clock,
    runner: { ...fake.runnerOptions(), clock: h.clock, runtimeDir: join(root, "runtime"), killGraceMs: 300 },
    nineRouterKeychain: { read: () => "k", exists: () => true, write: () => {}, remove: () => {} },
    providersDir: join(root, "providers"),
    relay,
  });
  const grok = h.config.backends.find(isNineRouterBackend);
  if (!grok) throw new Error("no ninerouter entry");
  return { h, grokDir: gatewayConfigDir(join(root, "providers"), grok) };
}

async function turn(h: Harness, text: string): Promise<void> {
  const c = candidate({ text }, h.clock.now());
  await h.send(c);
  await h.drain();
  await vi.waitFor(
    () => {
      expect(["done", "failed", "skipped_policy"]).toContain(
        h.store.inbox.get(SELF_JID, c.messageId)?.status,
      );
    },
    { timeout: 8000, interval: 20 },
  );
}

describe("last-resort fallback: notices to the owner", () => {
  it("Given Claude at its limit for hours, When the owner asks, Then Grok answers and one notice says it is the last-resort fallback with the same tools and permissions", async () => {
    const { h, grokDir } = harness();
    const resetsAt = Math.floor((h.clock.now() + 5 * HOUR) / 1000);
    fake.setScenario({
      steps: scenarios.usageLimit(resetsAt).steps,
      byConfigDir: { [grokDir]: scenarios.success("reply from Grok").steps },
    });

    await turn(h, "hi");

    const texts = h.reply.texts();
    expect(texts[0]).toBe("reply from Grok");
    expect(texts[1]).toContain(
      "This reply came from the account grok: the account claude-1 hit its plan usage limit",
    );
    expect(texts[1]).toContain("This is the last-resort fallback");
    expect(texts[1]).toContain("under the same permissions and approvals");
    expect(texts).toHaveLength(2);
  });

  it("Given Grok answered and Claude is back, When the owner asks again, Then Claude answers and the notice says so", async () => {
    const { h, grokDir } = harness();
    const resetsAt = Math.floor((h.clock.now() + 5 * HOUR) / 1000);
    fake.setScenario({
      steps: scenarios.usageLimit(resetsAt).steps,
      byConfigDir: { [grokDir]: scenarios.success("reply from Grok").steps },
    });
    await turn(h, "hi");
    h.clock.advance(5 * HOUR + 60_000);
    fake.setScenario(scenarios.success("reply from Claude"));

    await turn(h, "and now?");

    const texts = h.reply.texts().slice(2);
    expect(texts[0]).toBe("reply from Claude");
    expect(texts[1]).toContain(
      "I am answering from the account claude-1 again (so far the account answering was grok)",
    );
    expect(fake.spawns().at(-1)?.configDir).toBeNull();
  });

  it("Given Claude at its limit for 5 minutes only, When the owner asks, Then Grok stays idle and the notice is today's usage-limit one", async () => {
    const { h } = harness();
    const resetsAt = Math.floor((h.clock.now() + 5 * 60_000) / 1000);
    fake.setScenario(scenarios.usageLimit(resetsAt));

    await turn(h, "hi");

    expect(h.reply.texts()).toHaveLength(1);
    expect(h.reply.texts()[0]).toContain(
      "I hit the usage limit of the Claude plan. I will come back on my own at",
    );
    expect(fake.spawns()).toHaveLength(1);
  });
});
