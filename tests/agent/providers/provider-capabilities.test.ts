import { describe, expect, it } from "vitest";
import { failureNotice } from "../../../src/agent/auto-retry.js";
import { probeBackendLogin } from "../../../src/agent/backend-login-probe.js";
import { backendSwitchNotice } from "../../../src/agent/limits.js";
import { capabilityWords, describeBackend } from "../../../src/agent/providers/provider-description.js";
import { formatQueueUsage } from "../../../src/agent/usage-queue.js";
import type { ClaudeRunResult } from "../../../src/core/agent-ports.js";
import { ANTHROPIC_CAPABILITIES, GATEWAY_DEFAULT_CAPABILITIES } from "../../../src/core/model-provider.js";
import { backendDoctorChecks } from "../../../src/daemon/backend-doctor.js";
import { type BackendSpec, parseAssistantConfig } from "../../../src/policy/assistant-config-schema.js";
import { FakeClock } from "../../helpers/fake-clock.js";

const clock = new FakeClock(1_700_000_000_000);

function queue(backends: unknown): BackendSpec[] {
  return parseAssistantConfig({ backends }).backends;
}

const home = { id: "claude-1" };
const nine = { id: "nine", kind: "ninerouter", model: "cc/claude-sonnet-5" };

function find(specs: BackendSpec[], id: string): BackendSpec {
  const spec = specs.find((entry) => entry.id === id);
  if (!spec) throw new Error(`no ${id}`);
  return spec;
}

describe("describeBackend: what each queue entry is, in one place", () => {
  it("Given the Claude accounts, When described, Then the login is `claude auth login` (the folder only enters the doctor) and the capabilities are Anthropic's", () => {
    const specs = queue([home, { id: "claude-2", configDir: "/acc 2" }]);

    expect(describeBackend(find(specs, "claude-1"))).toMatchObject({
      displayName: "Claude Code",
      loginHint: "claude auth login",
      capabilities: ANTHROPIC_CAPABILITIES,
    });
    expect(describeBackend(find(specs, "claude-2")).loginHint).toBe("claude auth login");
  });

  it("Given 9router with the default and with declared capabilities, When described, Then the default is conservative and the entry can widen it", () => {
    const specs = queue([
      home,
      nine,
      { id: "nine-img", kind: "ninerouter", model: "m2", capabilities: { images: true } },
    ]);

    expect(describeBackend(find(specs, "nine"))).toMatchObject({
      displayName: "9router",
      loginHint: "wa 9router key set",
      capabilities: GATEWAY_DEFAULT_CAPABILITIES,
    });
    expect(describeBackend(find(specs, "nine-img")).capabilities?.images).toBe(true);
  });

  it("Given the older paths, When described, Then they have no single-harness capabilities (their own rules)", () => {
    const specs = queue([
      home,
      { id: "agent-1", kind: "agent-cli", workDir: "/w" },
      { id: "http", kind: "openai-http", model: "m" },
    ]);

    expect(describeBackend(find(specs, "agent-1"))).toMatchObject({
      displayName: "Cursor Agent",
      capabilities: null,
    });
    expect(describeBackend(find(specs, "http"))).toMatchObject({
      displayName: "9router text-only",
      capabilities: null,
    });
  });

  it("Given the default gateway capabilities, When turned into a phrase, Then it says what changes in the turn", () => {
    expect(capabilityWords(GATEWAY_DEFAULT_CAPABILITIES)).toBe(
      "persona folded into the text, tools translated by the provider, one tool at a time, no images, does not serve groups, no cost reported",
    );
  });
});

describe("account switch notice", () => {
  it("Given 9router skipped without a key, When Claude answers, Then the notice names the provider and the command, without guessing from the id", () => {
    const text = backendSwitchNotice(
      "claude-1",
      {
        reason: "skipped",
        fromId: null,
        skipped: [
          {
            backendId: "nine",
            reason: "needs_login",
            until: null,
            provider: { name: "9router", loginHint: "run `wa 9router key set`" },
          },
        ],
      },
      false,
      clock.now(),
    );

    expect(text).toBe(
      "This reply came from the account claude-1: the backend nine is not logged in to 9router (run `wa 9router key set`).",
    );
  });

  it("Given a Claude account skipped without login, When another answers, Then the text is the same as before", () => {
    const text = backendSwitchNotice(
      "claude-2",
      {
        reason: "skipped",
        fromId: null,
        skipped: [{ backendId: "claude-1", reason: "needs_login", until: null }],
      },
      false,
      clock.now(),
    );

    expect(text).toBe(
      "This reply came from the account claude-2: the account claude-1 is not logged in on the Mac.",
    );
  });

  it("Given 9router down, When Claude answers, Then the notice names the provider", () => {
    const text = backendSwitchNotice(
      "claude-1",
      {
        reason: "skipped",
        fromId: null,
        skipped: [
          {
            backendId: "nine",
            reason: "unavailable",
            until: null,
            provider: { name: "9router", loginHint: "x" },
          },
        ],
      },
      false,
      clock.now(),
    );

    expect(text).toContain("the backend nine (9router) did not respond");
  });
});

describe("/usage with the single-harness providers", () => {
  const options = (backends: BackendSpec[]) => ({
    backends,
    command: "/bin/claude",
    agentCommand: null,
    home: "/home",
    parentEnv: {},
    stateDir: "/state",
    clock,
    backendStates: () => [],
  });

  it("Given 9router in the queue, When the owner asks for /usage, Then it shows model, capabilities and login, without running a model", async () => {
    const specs = queue([home, nine]);

    const text = await formatQueueUsage(
      options(specs),
      async (spec) => (spec.kind === "ninerouter" ? { loggedIn: false } : null),
      async () => "claude usage",
    );

    expect(text).toContain(
      "*nine* (9router)\nmodel: cc/claude-sonnet-5\ncapabilities: persona folded into the text",
    );
    expect(text).toContain("login: 9router key missing (run `wa 9router key set`)");
  });
});

describe("/usage of the 9router text-only path", () => {
  it("Given an openai-http entry, When the owner asks for /usage, Then the title has no doubled parentheses", async () => {
    const specs = queue([home, { id: "http", kind: "openai-http", model: "nim-combo" }]);

    const text = await formatQueueUsage(
      {
        backends: specs,
        command: "/bin/claude",
        agentCommand: null,
        home: "/home",
        parentEnv: {},
        stateDir: "/state",
        clock,
        backendStates: () => [],
      },
      async () => ({ loggedIn: true }),
      async () => "claude usage",
    );

    expect(text).toContain("*http* (9router text-only)");
    expect(text).not.toContain("((");
    expect(text).not.toContain("))");
  });
});

describe("doctor with the single-harness providers", () => {
  const input = (backends: BackendSpec[]) => ({
    backends,
    running: "running" as const,
    approvedWaitsRestart: false,
    pending: null,
    states: [],
    login: new Map(),
    now: clock.now(),
  });

  it("Given 9router available, When the doctor runs, Then the line is ok and states the model and capabilities", () => {
    const checks = backendDoctorChecks(input(queue([home, nine])));

    expect(checks.find((check) => check.name === "Assistant backend nine")).toEqual({
      name: "Assistant backend nine",
      status: "ok",
      detail:
        "ok (serves assistant-turn, aux-no-tools; login not checked; model cc/claude-sonnet-5, persona folded into the text, one tool at a time, no images, no groups, no quota probe)",
    });
  });

  it("Given 9router without a key, When the doctor runs, Then it tells the owner to store the key", () => {
    const backends = queue([home, nine]);
    const checks = backendDoctorChecks({
      ...input(backends),
      login: new Map([["nine", { loggedIn: false }]]),
    });

    expect(checks.find((check) => check.name === "Assistant backend nine")?.fix).toBe(
      "Run `wa 9router key set`.",
    );
  });

  it("Given a queue without a Claude account in ~/.claude, When the doctor runs, Then it accepts it and warns that dev sessions are left without an account", () => {
    const checks = backendDoctorChecks(input(queue([nine])));

    expect(checks.find((check) => check.name === "Assistant backends (Anthropic account)")).toMatchObject({
      status: "warn",
    });
    expect(checks.find((check) => check.name === "Assistant backend nine")?.status).toBe("ok");
  });

  it("Given a queue with the ~/.claude account, When the doctor runs, Then there is no Anthropic account warning", () => {
    const checks = backendDoctorChecks(input(queue([home, nine])));

    expect(checks.some((check) => check.name === "Assistant backends (Anthropic account)")).toBe(false);
  });
});

describe("login check", () => {
  const probeInput = (exists: boolean) => ({
    command: null,
    agentCommand: null,
    home: "/home",
    parentEnv: {},
    nineRouterKeychain: { exists: () => exists },
    exec: async () => {
      throw new Error("should not run anything");
    },
  });

  it("Given 9router, When the login is checked, Then it only looks at whether the key exists in the Keychain", async () => {
    const nineSpec = find(queue([home, nine]), "nine");

    expect(await probeBackendLogin(nineSpec, probeInput(true))).toEqual({ loggedIn: true });
    expect(await probeBackendLogin(nineSpec, probeInput(false))).toEqual({ loggedIn: false });
  });
});

describe("missing-login notice when nothing answered", () => {
  const result = (backendId: string): ClaudeRunResult => ({
    ok: false,
    text: "",
    sessionId: "s",
    numTurns: 0,
    costUsdDelta: 0,
    costUsdTotal: 0,
    permissionDenials: [],
    failure: "not_logged_in",
    backendId,
  });
  const notice = (backends: unknown, backendId: string) =>
    failureNotice({
      result: result(backendId),
      config: parseAssistantConfig({ enabled: true, backends }),
      autoRetry: "none",
      calls: [],
      usageLimit: () => "LIMIT",
    });

  it("Given only 9router in the queue and no key, When the turn fails, Then the notice says to store the key, not to log in to Claude", () => {
    expect(notice([nine], "nine")).toBe(
      "9router is not logged in on the Mac. Run `wa 9router key set` there and, if I paused, send /resume.",
    );
  });

  it("Given the Claude account without login, When the turn fails, Then the notice is the same as before", () => {
    expect(notice([home], "claude-1")).toBe(
      "Claude is not logged in on the Mac. Run `claude auth login` there and, if I paused, send /resume.",
    );
  });
});
