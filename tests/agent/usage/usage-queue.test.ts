import { describe, expect, it } from "vitest";
import type { AccountAdvice, AccountAdvisor } from "../../../src/agent/backends/account-advisor.js";
import {
  createQueueUsageProbe,
  formatClaudeUsageSection,
  formatQueueUsage,
} from "../../../src/agent/usage-queue.js";
import {
  type BackendSpec,
  isClaudeCliBackend,
  parseAssistantConfig,
} from "../../../src/policy/assistant-config-schema.js";
import { FakeClock } from "../../helpers/fake-clock.js";

const SAMPLE = [
  "Current session: 40% used · resets Dec 3 at 9:30am",
  "Current week (all models): 12% used · resets Dec 9 at 9am",
].join("\n");

const clock = new FakeClock(1_700_000_000_000);
const stateDir = "/state";

function queue(backends: unknown): BackendSpec[] {
  return parseAssistantConfig({ backends }).backends;
}

const baseOptions = (backends: BackendSpec[]) => ({
  backends,
  command: "/bin/claude",
  agentCommand: null,
  home: "/home",
  parentEnv: {},
  stateDir,
  clock,
  backendStates: () => [],
});

describe("formatClaudeUsageSection", () => {
  it("given raw /usage output, when formatted with an id, then the heading names the backend", () => {
    const text = formatClaudeUsageSection("claude-2", SAMPLE);
    expect(text).toContain("Account claude-2");
    expect(text).toContain("40% used");
  });
});

describe("formatQueueUsage", () => {
  it("given two claude-cli backends, when formatQueueUsage runs without a claudeUsage mock, then exec sees CLAUDE_CONFIG_DIR per account", async () => {
    const backends = queue([{ id: "claude-1" }, { id: "claude-2", configDir: "/acc2" }]);
    const seen: { configDir: string | undefined; cwd: string; args: readonly string[] }[] = [];
    const text = await formatQueueUsage(
      {
        ...baseOptions(backends),
        home: "/Users/me",
        parentEnv: { HOME: "/Users/me", PATH: "/bin" },
        exec: async (_command, args, options) => {
          seen.push({ configDir: options.env.CLAUDE_CONFIG_DIR, cwd: options.cwd, args });
          return SAMPLE;
        },
      },
      async () => ({ loggedIn: true }),
    );
    expect(seen).toHaveLength(2);
    expect(seen[0]).toMatchObject({
      configDir: undefined,
      cwd: "/state/usage-probe/claude-1",
      args: ["-p", "/usage"],
    });
    expect(seen[1]).toMatchObject({
      configDir: "/acc2",
      cwd: "/state/usage-probe/claude-2",
      args: ["-p", "/usage"],
    });
    expect(text).toContain("Account claude-1");
    expect(text).toContain("Account claude-2");
  });

  it("given a claude-cli backend without login, when formatQueueUsage runs, then the login line appears before the usage text", async () => {
    const backends = queue([{ id: "claude-1" }, { id: "claude-2", configDir: "/acc2" }]);
    const text = await formatQueueUsage(
      {
        ...baseOptions(backends),
        exec: async () => SAMPLE,
      },
      async (spec) => ({ loggedIn: spec.id !== "claude-2" }),
    );
    expect(text).toMatch(/\*claude-2\*[\s\S]*login: needs a login on the Mac/);
    expect(text).toContain("40% used");
  });

  it("given two claude-cli backends, when probed, then each account gets its own section without calling the model", async () => {
    const backends = queue([{ id: "claude-1" }, { id: "claude-2", configDir: "/acc2" }]);
    const seen: { id: string; configDir?: string }[] = [];
    const text = await formatQueueUsage(
      baseOptions(backends),
      async () => ({ loggedIn: true }),
      async (spec) => {
        seen.push({
          id: spec.id,
          configDir: isClaudeCliBackend(spec) ? (spec.configDir ?? undefined) : undefined,
        });
        return formatClaudeUsageSection(spec.id, SAMPLE);
      },
    );
    expect(seen.map((s) => s.id)).toEqual(["claude-1", "claude-2"]);
    expect(text).toContain("*claude-1*");
    expect(text).toContain("*claude-2*");
    expect(text).toContain("Account claude-1");
    expect(text).toContain("Account claude-2");
    expect(text).toContain("without running the model");
  });

  it("given agent-cli and openai-http backends, when reported, then only doctor state appears without provider quota", async () => {
    const backends = queue([
      { id: "claude-1" },
      {
        id: "cursor-agent",
        kind: "agent-cli",
        workDir: "/w/cursor",
        classes: ["aux-no-tools"],
      },
      {
        id: "9router",
        kind: "openai-http",
        model: "nim-combo",
        classes: ["aux-no-tools"],
      },
    ]);
    const text = await formatQueueUsage(
      {
        ...baseOptions(backends),
        assistantUsage: () => ({ spentUsd: 1.25, runsLastHour: 3 }),
        backendStates: () => [],
      },
      async (spec) =>
        spec.id === "cursor-agent"
          ? { loggedIn: false }
          : spec.id === "9router"
            ? { loggedIn: true }
            : { loggedIn: true },
      async (spec) => formatClaudeUsageSection(spec.id, SAMPLE),
    );
    expect(text).toContain("Assistant local spend");
    expect(text).toContain("US$ 1.25");
    expect(text).toContain("*cursor-agent*");
    expect(text).toContain("agent login");
    expect(text).toContain("*9router*");
    expect(text).toContain("does not read this backend's balance");
    expect(text).not.toMatch(/% used.*9router/);
  });

  it("given a blocked backend in agent_backend_state, when reported, then blocked-until appears", async () => {
    const backends = queue([{ id: "claude-1" }, { id: "claude-2", configDir: "/acc2" }]);
    const until = clock.now() + 3_600_000;
    const text = await formatQueueUsage(
      {
        ...baseOptions(backends),
        backendStates: () => [
          {
            account: "~/.claude",
            backendId: "claude-1",
            blockedUntil: null,
            blockReason: null,
            blockedAt: null,
            blockIdentity: null,
            lastAnsweredAt: null,
            lastFailure: null,
            updatedAt: clock.now(),
          },
          {
            account: "/acc2",
            backendId: "claude-2",
            blockedUntil: until,
            blockReason: "usage_limit",
            blockedAt: clock.now(),
            blockIdentity: null,
            lastAnsweredAt: null,
            lastFailure: "usage_limit",
            updatedAt: clock.now(),
          },
        ],
      },
      async () => ({ loggedIn: true }),
      async (spec) => formatClaudeUsageSection(spec.id, SAMPLE),
    );
    expect(text).toContain("State in the daemon");
    expect(text).toContain("claude-2");
    expect(text).toMatch(/plan usage limit/);
  });
});

describe("createQueueUsageProbe", () => {
  it("given a queue with only openai-http, when probed with a fake keychain, then login reflects the key without calling a model", async () => {
    const backends: BackendSpec[] = [
      {
        id: "9router",
        kind: "openai-http",
        baseUrl: "http://127.0.0.1:20128/v1",
        model: "nim-combo",
        keyRef: "keychain:9router",
        classes: ["aux-no-tools"],
      },
    ];
    const withoutKey = createQueueUsageProbe({
      backends: () => backends,
      command: null,
      agentCommand: null,
      home: "/home",
      parentEnv: {},
      stateDir,
      clock,
      backendStates: () => [],
      nineRouterKeychain: { exists: () => false },
    });
    expect(await withoutKey()).toContain("9router key missing");

    const withKey = createQueueUsageProbe({
      backends: () => backends,
      command: null,
      agentCommand: null,
      home: "/home",
      parentEnv: {},
      stateDir,
      clock,
      backendStates: () => [],
      nineRouterKeychain: { exists: () => true },
    });
    const text = await withKey();
    expect(text).toContain("*9router*");
    expect(text).toContain("login: ok");
    expect(text).toContain("available for the daemon to use");
    expect(text).not.toMatch(/% used/);
  });

  it("given no configured claude command and a resolver, when probed, then the usage is read with the resolved binary instead of saying it is not configured", async () => {
    const commands: string[] = [];
    const probe = createQueueUsageProbe({
      backends: () => queue([{ id: "claude-1" }]),
      command: null,
      resolveCommand: async () => "/found/claude",
      agentCommand: null,
      home: "/home",
      parentEnv: {},
      stateDir,
      clock,
      backendStates: () => [],
      exec: async (command) => {
        commands.push(command);
        return SAMPLE;
      },
    });

    const text = await probe();

    expect(text).not.toContain("not configured");
    expect(commands).toContain("/found/claude");
    expect(text).toContain("40%");
  });

  it("given no command and no resolver result, when probed, then it says the binary is not configured", async () => {
    const probe = createQueueUsageProbe({
      backends: () => queue([{ id: "claude-1" }]),
      command: null,
      resolveCommand: async () => null,
      agentCommand: null,
      home: "/home",
      parentEnv: {},
      stateDir,
      clock,
      backendStates: () => [],
    });

    expect(await probe()).toContain("not configured");
  });

  describe("account manager as a source", () => {
    const NOW = 1_700_000_000_000;
    const adviceOf = (measuredAt: number): AccountAdvice => ({
      fetchedAt: NOW,
      activeAccountId: "work",
      accounts: [
        {
          id: "work",
          configDir: "/acc2",
          measured: true,
          measuredAt,
          blocked: false,
          blockedUntil: null,
          headroomPercent: 62,
          fiveHourPercent: 33,
          fiveHourResetsAt: NOW + 3_600_000,
          weeklyPercent: 38,
          weeklyResetsAt: NOW + 86_400_000,
        },
      ],
    });
    const advisorOf = (advice: AccountAdvice): AccountAdvisor => ({
      read: () => advice,
      refresh: async () => {},
    });
    const usageClock = new FakeClock(NOW);
    const managerOptions = (backends: BackendSpec[]) => {
      const { backends: _list, ...rest } = baseOptions(backends);
      return { ...rest, backends: () => backends, clock: usageClock };
    };

    it("given the default slot measured recently by the account manager, when probed, then the manager's numbers are used and claude is not run", async () => {
      const execs: string[] = [];
      const probe = createQueueUsageProbe({
        ...managerOptions(queue([{ id: "claude-1" }])),
        advisor: advisorOf(adviceOf(NOW - 60_000)),
        exec: async (_command, args) => {
          execs.push(args.join(" "));
          return SAMPLE;
        },
      });
      const text = await probe();
      expect(text).toContain("33% used");
      expect(text).toContain("38% used");
      expect(text).toContain("account manager 1 min ago");
      expect(execs).not.toContain("-p /usage");
    });

    it("given the default slot measured long ago, when probed, then its own /usage is read instead", async () => {
      const probe = createQueueUsageProbe({
        ...managerOptions(queue([{ id: "claude-1" }])),
        advisor: advisorOf(adviceOf(NOW - 3_600_000)),
        exec: async () => SAMPLE,
      });
      expect(await probe()).toContain("40% used");
    });

    it("given an account whose /usage does not answer, when the manager measured it, then its numbers fill in with their age", async () => {
      const probe = createQueueUsageProbe({
        ...managerOptions(queue([{ id: "claude-1" }, { id: "claude-2", configDir: "/acc2" }])),
        advisor: advisorOf(adviceOf(NOW - 3_600_000)),
        exec: async () => {
          throw new Error("timeout");
        },
      });
      const text = await probe();
      expect(text).toContain("33% used");
      expect(text).toContain("60 min ago");
      expect(text).not.toContain("did not answer");
    });

    it("given /usage does not answer and the manager has no measurement, when probed, then it says it could not read", async () => {
      const probe = createQueueUsageProbe({
        ...managerOptions(queue([{ id: "claude-1" }, { id: "claude-2", configDir: "/other" }])),
        advisor: advisorOf(adviceOf(NOW)),
        exec: async () => {
          throw new Error("timeout");
        },
      });
      expect(await probe()).toContain("did not answer");
    });
  });
});
