import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AnthropicProvider } from "../../../src/agent/providers/anthropic-provider.js";
import { type RunnerRequest, SpawnClaudeRunner } from "../../../src/agent/runner/claude-runner.js";
import {
  buildAssistantProfile,
  withProviderEnv,
  withProviderModel,
} from "../../../src/agent/runner/launch-profile.js";
import {
  GATEWAY_DEFAULT_CAPABILITIES,
  type ModelProvider,
  type ProviderFailure,
  type ProviderLaunch,
  type ProviderPrepareResult,
} from "../../../src/core/model-provider.js";
import { ev, FakeClaudeProcess, scenarios } from "../../helpers/fake-claude-runner.js";

const SESSION = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

describe("withProviderEnv", () => {
  it("Given an environment with credentials and a provider with a base URL and token, When the environment is built, Then only the provider defines ANTHROPIC_*", () => {
    const env = withProviderEnv(
      { PATH: "/bin", ANTHROPIC_API_KEY: "leak", CLAUDE_CONFIG_DIR: "/x", CURSOR_API_KEY: "leak" },
      { ANTHROPIC_BASE_URL: "http://127.0.0.1:1", ANTHROPIC_AUTH_TOKEN: "run-token" },
    );
    expect(env).toEqual({
      PATH: "/bin",
      ANTHROPIC_BASE_URL: "http://127.0.0.1:1",
      ANTHROPIC_AUTH_TOKEN: "run-token",
    });
  });

  it("Given a provider that tries a key outside the allowlist, When the environment is built, Then it throws", () => {
    expect(() => withProviderEnv({}, { ANTHROPIC_API_KEY: "x" } as unknown as ProviderLaunch["env"])).toThrow(
      /not allowed/,
    );
  });
});

describe("withProviderModel", () => {
  const argv = ["--model", "sonnet", "--fallback-model", "haiku", "--tools", ""];

  it("Given the model and fallback kept, When applied, Then argv does not change", () => {
    expect(withProviderModel(argv, { model: null, fallbackModel: "keep" })).toEqual(argv);
  });

  it("Given a provider model and the fallback dropped, When applied, Then it swaps --model and removes --fallback-model", () => {
    expect(withProviderModel(argv, { model: "cx/gpt-5.5", fallbackModel: null })).toEqual([
      "--model",
      "cx/gpt-5.5",
      "--tools",
      "",
    ]);
  });
});

describe("AnthropicProvider: the usual launch", () => {
  it("Given the ~/.claude account, When prepared, Then there is no variable at all and the model is the profile's", async () => {
    const prepared = await new AnthropicProvider(null).prepare();
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.launch.env).toEqual({});
    expect(prepared.launch.model).toBeNull();
    expect(prepared.launch.fallbackModel).toBe("keep");
  });

  it("Given the folder of an account that does not exist, When the login is asked, Then it needs a login", () => {
    expect(new AnthropicProvider("/nope", () => false).needsLogin()).toBe(true);
    expect(new AnthropicProvider(null, () => false).needsLogin()).toBe(false);
  });
});

class ScriptedProvider implements ModelProvider {
  readonly kind = "ninerouter" as const;
  readonly displayName = "test";
  readonly loginHint = "nothing";
  readonly capabilities = GATEWAY_DEFAULT_CAPABILITIES;
  releases = 0;
  prepares = 0;
  seen: ProviderFailure | null = null;
  constructor(
    private readonly env: ProviderLaunch["env"],
    private readonly refuse: ProviderFailure | null = null,
  ) {}
  needsLogin(): boolean {
    return false;
  }
  async prepare(): Promise<ProviderPrepareResult> {
    this.prepares++;
    if (this.refuse) return { ok: false, ...this.refuse };
    return {
      ok: true,
      launch: {
        env: this.env,
        model: "nine/model",
        fallbackModel: null,
        failure: () => this.seen,
        release: async () => {
          this.releases++;
        },
      },
    };
  }
}

describe("SpawnClaudeRunner with a provider", () => {
  let fake: FakeClaudeProcess;
  let cwd: string;

  beforeEach(() => {
    fake = new FakeClaudeProcess();
    cwd = mkdtempSync(join(tmpdir(), "provider-run-"));
  });
  afterEach(() => {
    fake.cleanup();
    rmSync(cwd, { recursive: true, force: true });
  });

  function request(): RunnerRequest {
    return {
      runId: "run-p",
      prompt: "hi",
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
        allowedTools: [],
        appendSystemPrompt: "PERSONA",
      }),
      signal: new AbortController().signal,
      limits: { wallClockMs: 10_000, idleMs: 5_000, maxTurns: 3, maxBudgetUsd: null },
    };
  }

  function runner(provider: ModelProvider) {
    return new SpawnClaudeRunner({ ...fake.runnerOptions(), runtimeDir: cwd, killGraceMs: 300, provider });
  }

  it("Given a gateway provider, When the run ends well, Then the child receives only its environment, its model and the same profile, and the token is revoked", async () => {
    fake.setScenario(scenarios.success("ok"));
    const provider = new ScriptedProvider({
      CLAUDE_CONFIG_DIR: "/state/providers/nine",
      ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
      ANTHROPIC_AUTH_TOKEN: "run-token",
    });

    const result = await runner(provider).run(request());

    expect(result.ok).toBe(true);
    const rec = fake.record();
    expect(rec.envKeys).toEqual(expect.arrayContaining(["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"]));
    expect(rec.configDir).toBe("/state/providers/nine");
    expect(rec.argv[rec.argv.indexOf("--model") + 1]).toBe("nine/model");
    expect(rec.argv).not.toContain("--fallback-model");
    expect(rec.argv[rec.argv.indexOf("--append-system-prompt") + 1]).toBe("PERSONA");
    for (const flag of [
      "--strict-mcp-config",
      "--permission-prompt-tool",
      "--settings",
      "--setting-sources",
    ]) {
      expect(rec.argv).toContain(flag);
    }
    expect(provider.releases).toBe(1);
  });

  it("Given the upstream returned 429 and claude reported a generic API error, When the run fails, Then the failure is usage_limit and the token is revoked", async () => {
    fake.setScenario({
      steps: [ev.init(), ev.result({ is_error: true, result: "API Error", num_turns: 0 }), { exit: 1 }],
    });
    const provider = new ScriptedProvider({ ANTHROPIC_BASE_URL: "http://127.0.0.1:9" });
    provider.seen = { failure: "usage_limit", usageLimitResetsAt: 1_900_000_000 };

    const result = await runner(provider).run(request());

    expect(result).toMatchObject({ ok: false, failure: "usage_limit", usageLimitResetsAt: 1_900_000_000 });
    expect(provider.releases).toBe(1);
  });

  it("Given a gateway 429 that claude retried and then the run stopped at max_turns, When the run fails, Then the failure stays max_turns", async () => {
    fake.setScenario({
      steps: [
        ev.init(),
        ev.text("partial"),
        ev.result({ is_error: true, subtype: "error_max_turns", num_turns: 3 }),
      ],
    });
    const provider = new ScriptedProvider({ ANTHROPIC_BASE_URL: "http://127.0.0.1:9" });
    provider.seen = { failure: "usage_limit" };

    const result = await runner(provider).run(request());

    expect(result).toMatchObject({ ok: false, failure: "max_turns" });
  });

  it("Given the gateway saw a failure and claude exited without a result, When the run fails, Then the process failure stays (only an API failure is replaced)", async () => {
    fake.setScenario(scenarios.exitNonzero(1));
    const provider = new ScriptedProvider({ ANTHROPIC_BASE_URL: "http://127.0.0.1:9" });
    provider.seen = { failure: "backend_unavailable" };

    const result = await runner(provider).run(request());

    expect(result).toMatchObject({ ok: false, failure: "exit_nonzero" });
  });

  it("Given a provider that refuses to prepare, When it runs, Then no process starts and the failure is the provider's", async () => {
    fake.setScenario(scenarios.success("should not happen"));
    const provider = new ScriptedProvider({}, { failure: "backend_unavailable" });

    const result = await runner(provider).run(request());

    expect(result).toMatchObject({ ok: false, failure: "backend_unavailable" });
    expect(fake.spawns()).toHaveLength(0);
  });

  it("Given a provider that throws while preparing, When it runs, Then the turn does not crash: no process starts and the failure is backend_unavailable", async () => {
    fake.setScenario(scenarios.success("should not happen"));
    const provider = new ScriptedProvider({});
    provider.prepare = async () => {
      throw new Error("Keychain travado");
    };

    const result = await runner(provider).run(request());

    expect(result).toMatchObject({ ok: false, failure: "backend_unavailable" });
    expect(fake.spawns()).toHaveLength(0);
  });

  it("Given a request already cancelled, When it runs, Then the provider does not even prepare", async () => {
    const provider = new ScriptedProvider({});
    const ctrl = new AbortController();
    ctrl.abort();

    const result = await runner(provider).run({ ...request(), signal: ctrl.signal });

    expect(result.failure).toBe("killed");
    expect(provider.prepares).toBe(0);
  });
});
