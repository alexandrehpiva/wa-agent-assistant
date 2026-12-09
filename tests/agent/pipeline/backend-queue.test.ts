/**
 * The assistant turn through the account queue, end to end: pipeline, `BackendRouter`, `SpawnClaudeRunner` and the
 * fake-claude (each account is a folder, `CLAUDE_CONFIG_DIR`). The notice to the owner comes from the pipeline.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type BackendRouter, createClaudeCliRouter } from "../../../src/agent/backends/index.js";
import { formatLocal } from "../../../src/agent/daemon-state.js";
import { buildAssistantProfile } from "../../../src/agent/runner/launch-profile.js";
import type { MemoryInjector } from "../../../src/core/agent-ports.js";
import { HOME_ACCOUNT_LABEL } from "../../../src/policy/assistant-config-schema.js";
import { ev, FakeClaudeProcess, type FakeScenario, scenarios } from "../../helpers/fake-claude-runner.js";
import { candidate, createHarness, type Harness, SELF_JID } from "./helpers.js";

const NOW = 1_800_000_000_000;
const RESETS_AT_SEC = Math.floor((NOW + 3_600_000) / 1000);

let fake: FakeClaudeProcess;
let root: string;
let account2: string;

beforeEach(() => {
  fake = new FakeClaudeProcess();
  root = mkdtempSync(join(tmpdir(), "backend-queue-"));
  account2 = join(root, "account-2");
  for (const dir of [account2, join(root, "workspace"), join(root, "runtime")]) mkdirSync(dir);
});
afterEach(() => {
  fake.cleanup();
  rmSync(root, { recursive: true, force: true });
});

/**
 * Pipeline harness with two accounts and the real runner (the child is the fake-claude). `afterRunMs` advances the
 * clock after each run (the time between an attempt and its recovery); `beforeRun` receives the index of each call to
 * the router before it happens (to change the scenario or record a block between the attempt and the recovery).
 */
function queueHarness(
  options: { memoryInjector?: MemoryInjector; afterRunMs?: number; beforeRun?: (index: number) => void } = {},
): Harness {
  let router: BackendRouter | null = null;
  let runs = 0;
  const h = createHarness({
    config: { backends: [{ id: "claude-1" }, { id: "claude-2", configDir: account2 }] },
    deps: {
      runner: {
        run: async (req) => {
          options.beforeRun?.(runs++);
          const result = await (router as BackendRouter).run(req);
          if (options.afterRunMs) h.clock.advance(options.afterRunMs);
          return result;
        },
      },
      ...(options.memoryInjector ? { memoryInjector: options.memoryInjector } : {}),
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
  router = createClaudeCliRouter({
    specs: () => h.config.backends,
    state: h.store.backends,
    clock: h.clock,
    runner: { ...fake.runnerOptions(), clock: h.clock, runtimeDir: join(root, "runtime"), killGraceMs: 300 },
  });
  return h;
}

function accounts(home: FakeScenario, second: FakeScenario): void {
  fake.setScenario({ steps: home.steps, byConfigDir: { [account2]: second.steps } });
}

/** The child is a real process: wait for the turn to finish (the inbox leaves `running`). */
async function turn(h: Harness, text: string): Promise<string> {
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
  return c.messageId;
}

describe("assistant turn through the account queue", () => {
  it("(a) Given account 1 hits the usage limit, when the owner asks, then account 2 answers and the owner gets one notice saying why and when account 1 is back", async () => {
    const h = queueHarness();
    accounts(scenarios.usageLimit(RESETS_AT_SEC), scenarios.success("reply from account 2"));

    await turn(h, "hi");

    expect(h.reply.texts()).toEqual([
      "reply from account 2",
      `This reply came from the account claude-2: the account claude-1 hit its plan usage limit and comes back at ${formatLocal(RESETS_AT_SEC * 1000, NOW)}.`,
    ]);
    expect(fake.spawns().map((spawn) => spawn.configDir)).toEqual([null, account2]);
  });

  it("(a) Given account 2 took over the conversation, when the owner asks again, then account 2 resumes it and no new notice is sent", async () => {
    const h = queueHarness();
    accounts(scenarios.usageLimit(RESETS_AT_SEC), scenarios.success("first"));
    await turn(h, "hi");
    accounts(scenarios.success("never"), scenarios.success("second"));

    await turn(h, "and now?");

    expect(h.reply.texts().slice(2)).toEqual(["second"]);
    const last = fake.spawns().at(-1);
    expect(last).toMatchObject({ configDir: account2, resume: true });
    expect(h.store.state.get().sessionTurns).toBe(2);
  });

  it("(a) Given a conversation on account 1 that then hits the limit, when the owner asks, then account 2 starts a new conversation carrying the recent history and the notice says so", async () => {
    const h = queueHarness();
    accounts(scenarios.success("first reply"), scenarios.success("never"));
    await turn(h, "remember the Orion project");
    const firstSession = h.store.state.get().claudeSessionId;
    accounts(scenarios.usageLimit(RESETS_AT_SEC), scenarios.success("carrying on from account 2"));

    await turn(h, "and the deadline?");

    const [, , moved] = fake.spawns();
    expect(moved).toMatchObject({ configDir: account2, resume: false });
    expect(moved?.sessionId).not.toBe(firstSession);
    expect(moved?.stdin).toContain("remember the Orion project");
    expect(moved?.stdin).toContain("and the deadline?");
    expect(h.reply.texts().at(-1)).toContain("I started a new conversation with the recent history");
    expect(h.store.state.get()).toMatchObject({ claudeSessionId: moved?.sessionId, sessionTurns: 1 });
  });

  it("(b) Given both accounts hit the usage limit, when the owner asks, then the notice is today's one with the earliest return, and the next request is held without spawning", async () => {
    const h = queueHarness();
    accounts(scenarios.usageLimit(RESETS_AT_SEC + 1800), scenarios.usageLimit(RESETS_AT_SEC));

    await turn(h, "hi");
    const held = await turn(h, "still there?");

    const notice = `I hit the usage limit of the Claude plan. I will come back on my own at ${formatLocal(RESETS_AT_SEC * 1000, NOW)}; until then I cannot run.`;
    expect(h.reply.texts()[0]).toBe(notice);
    expect(h.reply.texts().join("\n")).not.toContain("This reply came from the account");
    expect(fake.spawns()).toHaveLength(2);
    expect(h.store.inbox.get(SELF_JID, held)).toMatchObject({
      status: "skipped_policy",
      reason: "rate_limited",
    });
  });
});

describe("assistant turn through the account queue: review fixes", () => {
  it("(item 3) Given account 2 ran a tool and died midway while account 1 frees up, when the automatic retry of the same turn runs, then it stays on account 2", async () => {
    const h = queueHarness({ afterRunMs: 120_000 });
    h.store.backends.recordBlock(
      { account: HOME_ACCOUNT_LABEL, backendId: "claude-1" },
      { reason: "usage_limit", until: h.clock.now() + 60_000, failure: "usage_limit" },
    );
    fake.setScenario({
      steps: scenarios.success("never on account 1").steps,
      byConfigDir: {
        [account2]: [ev.init(), ev.toolUse("tu_1", "mcp__wa__wa_chats_list", {}), { exit: 1 }],
      },
    });

    await turn(h, "send the summary");

    expect(fake.spawns().map((spawn) => spawn.configDir)).toEqual([account2, account2]);
  });

  it("(item 7) Given account 1 at the usage limit and account 2 without login, when the owner keeps asking over the next hour, then the assistant never pauses", async () => {
    const h = queueHarness();
    h.store.backends.recordBlock(
      { account: HOME_ACCOUNT_LABEL, backendId: "claude-1" },
      { reason: "usage_limit", until: NOW + 3_600_000, failure: "usage_limit" },
    );
    accounts(scenarios.success("never"), scenarios.authFailure());

    for (let i = 0; i < 5; i++) {
      await turn(h, `request ${i}`);
      h.clock.advance(11 * 60_000);
    }

    expect(h.store.state.get()).toMatchObject({ paused: false, consecutiveFailures: 0 });
    expect(h.reply.texts().join("\n")).not.toContain("Paused after");
    expect(fake.spawns().every((spawn) => spawn.configDir === account2)).toBe(true);
  });

  it("(migration) Given a resumed conversation whose recent history carries a third-party answer, when it moves to account 2, then the run is tainted", async () => {
    const h = queueHarness();
    accounts(scenarios.success("first"), scenarios.success("never"));
    await turn(h, "hi");
    h.store.runs.insert({
      runId: "run_old",
      triggerKind: "phone",
      inboxIds: [],
      startedAt: NOW - 5000,
      endedAt: NOW - 4000,
      status: "ok",
      claudeSessionId: null,
      model: null,
      numTurns: 1,
      costUsd: 0,
      failure: null,
      tainted: true,
      delegatedSessionId: null,
    });
    h.store.trustedLog.add({
      kind: "assistant",
      text: "ANSWER-THAT-READ-THIRD-PARTIES",
      at: h.clock.now(),
      runId: "run_old",
    });
    accounts(scenarios.usageLimit(RESETS_AT_SEC), scenarios.success("carrying on"));

    await turn(h, "and now?");

    const moved = fake.spawns().at(-1);
    expect(moved).toMatchObject({ configDir: account2, resume: false });
    expect(moved?.stdin).toContain("ANSWER-THAT-READ-THIRD-PARTIES");
    const run = h.store.runs.list(1)[0];
    expect(run).toMatchObject({ status: "ok", tainted: true });
  });

  it("(migration) Given the memory was already sent to account 1's conversation, when it moves to account 2, then the new conversation gets the whole memory and its hash is recorded", async () => {
    const memoryInjector: MemoryInjector = {
      build: (_request, opts) =>
        opts.alreadySentHash === "H1"
          ? { block: "", hash: "H1", entryIds: [] }
          : { block: "<memory>FULL-MEMORY</memory>", hash: "H1", entryIds: ["m1"] },
    };
    const h = queueHarness({ memoryInjector });
    accounts(scenarios.success("first"), scenarios.success("never"));
    await turn(h, "hi");
    accounts(scenarios.usageLimit(RESETS_AT_SEC), scenarios.success("carrying on"));

    await turn(h, "and now?");

    const [, resumed, moved] = fake.spawns();
    expect(resumed?.stdin).not.toContain("FULL-MEMORY");
    expect(moved?.stdin).toContain("FULL-MEMORY");
    expect(h.store.state.get()).toMatchObject({ claudeSessionId: moved?.sessionId, memoryHashSent: "H1" });
  });

  it("(routes without the model) Given every account blocked, when the owner sends a command, then it is answered without spawning anything", async () => {
    const h = queueHarness();
    for (const [account, backendId] of [
      [HOME_ACCOUNT_LABEL, "claude-1"],
      [account2, "claude-2"],
    ] as const) {
      h.store.backends.recordBlock(
        { account, backendId },
        { reason: "usage_limit", until: NOW + 3_600_000, failure: "usage_limit" },
      );
    }
    accounts(scenarios.success("never"), scenarios.success("never"));

    await h.send(candidate({ text: "/status" }));
    await h.drain();

    expect(h.reply.texts().length).toBeGreaterThan(0);
    expect(fake.spawns()).toEqual([]);
  });
});

describe("assistant turn through the account queue: usage limit without a reset time", () => {
  const limitWithoutReset: FakeScenario = {
    steps: [
      ev.init(),
      ev.result({ is_error: true, result: "5-hour limit reached", api_error_status: 429, num_turns: 0 }),
      { exit: 1 },
    ],
  };

  it("Given account 1 at the usage limit without a reset time and account 2 without login, when the owner keeps asking, then the assistant never pauses, the notice has no time and the accounts are tried again only after the recheck", async () => {
    const h = queueHarness();
    accounts(limitWithoutReset, scenarios.authFailure());

    for (let i = 0; i < 4; i++) {
      await turn(h, `request ${i}`);
      h.clock.advance(60_000);
    }

    expect(fake.spawns()).toHaveLength(2);
    expect(h.store.state.get()).toMatchObject({ paused: false, consecutiveFailures: 0 });
    const texts = h.reply.texts().join("\n");
    expect(texts).toContain("I hit the usage limit of the Claude plan and stopped for now.");
    expect(texts).not.toContain("Paused after");
    expect(texts).not.toContain("I will come back on my own at");
    expect(h.store.backends.get(HOME_ACCOUNT_LABEL)).toMatchObject({ blockReason: "usage_limit_no_reset" });

    h.clock.advance(10 * 60_000);
    await turn(h, "and now?");

    expect(fake.spawns()).toHaveLength(4);
    expect(h.store.state.get().paused).toBe(false);
  });

  it("Given account 1 at the usage limit without a reset time, when the next turn runs, then account 2 answers and the notice says account 1 hit the limit, without a time", async () => {
    const h = queueHarness();
    accounts(limitWithoutReset, scenarios.success("from 2"));
    await turn(h, "hi");
    accounts(scenarios.success("never"), scenarios.success("from 2 again"));

    await turn(h, "again");

    expect(fake.spawns().map((spawn) => spawn.configDir)).toEqual([null, account2, account2]);
    expect(h.reply.texts().join("\n")).toContain(
      "This reply came from the account claude-2: the account claude-1 hit its plan usage limit.",
    );
  });
});

describe("assistant turn through the account queue: recoveries that change account", () => {
  const memoryInjector: MemoryInjector = {
    build: (_request, opts) =>
      opts.alreadySentHash === "H1"
        ? { block: "", hash: "H1", entryIds: [] }
        : { block: "<memory>FULL-MEMORY</memory>", hash: "H1", entryIds: ["m1"] },
  };
  const MARKUP = '<invoke name="wa_chats_list">\n<parameter name="limit">5</parameter>\n</invoke>';

  it("(C) Given a resumed conversation on account 1 whose attempt dies before any tool and account 1 blocked before the retry, when account 2 answers the retry, then the retry had the whole memory and the session restarts at turn 1 on account 2", async () => {
    const h = queueHarness({
      memoryInjector,
      beforeRun: (index) => {
        if (index === 2)
          h.store.backends.recordBlock(
            { account: HOME_ACCOUNT_LABEL, backendId: "claude-1" },
            { reason: "usage_limit", until: h.clock.now() + 3_600_000, failure: "usage_limit" },
          );
      },
    });
    accounts(scenarios.success("first"), scenarios.success("never"));
    await turn(h, "hi");
    accounts({ steps: [ev.init(), { exit: 1 }] }, scenarios.success("from account 2"));

    await turn(h, "and now?");

    const [, died, retried] = fake.spawns();
    expect(died).toMatchObject({ configDir: null, resume: true });
    expect(retried).toMatchObject({ configDir: account2, resume: false });
    expect(retried?.stdin).toContain("FULL-MEMORY");
    expect(h.store.state.get()).toMatchObject({
      claudeSessionId: retried?.sessionId,
      sessionTurns: 1,
      memoryHashSent: "H1",
    });
  });

  it("(C) Given a resumed conversation whose retry answers on the same account, when it ends, then the retry had the whole memory and the session restarts at turn 1", async () => {
    const h = queueHarness({
      memoryInjector,
      beforeRun: (index) => {
        if (index === 2) accounts(scenarios.success("again on account 1"), scenarios.success("never"));
      },
    });
    accounts(scenarios.success("first"), scenarios.success("never"));
    await turn(h, "hi");
    accounts({ steps: [ev.init(), { exit: 1 }] }, scenarios.success("never"));

    await turn(h, "and now?");

    const retried = fake.spawns()[2];
    expect(retried).toMatchObject({ configDir: null, resume: false });
    expect(retried?.stdin).toContain("FULL-MEMORY");
    expect(h.store.state.get()).toMatchObject({ claudeSessionId: retried?.sessionId, sessionTurns: 1 });
  });

  it("(H) Given account 2 ran a tool and answered with tool-call markup twice while account 1 frees up, when the fresh retry runs, then it stays on account 2", async () => {
    const h = queueHarness({ afterRunMs: 120_000 });
    h.store.backends.recordBlock(
      { account: HOME_ACCOUNT_LABEL, backendId: "claude-1" },
      { reason: "usage_limit", until: h.clock.now() + 60_000, failure: "usage_limit" },
    );
    fake.setScenario({
      steps: scenarios.success("never on account 1").steps,
      byConfigDir: {
        [account2]: [
          ev.init(),
          ev.toolUse("tu_1", "mcp__wa__wa_chats_list", {}),
          ev.toolResult("tu_1"),
          ev.text(MARKUP),
          ev.result({ result: MARKUP }),
        ],
      },
    });

    await turn(h, "list the chats");

    expect(fake.spawns().map((spawn) => spawn.configDir)).toEqual([account2, account2, account2]);
  });
});
