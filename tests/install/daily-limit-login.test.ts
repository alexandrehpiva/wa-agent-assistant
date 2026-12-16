import { describe, expect, it } from "vitest";
import { buildProgram, runProgram } from "../../src/cli/program.js";
import { isAffirmative } from "../../src/cli/runtime.js";
import { withLocale } from "../../src/i18n/index.js";
import {
  dailyBudgetFor,
  dailyBudgetForQueue,
  defaultInstallOptions,
  defaultQueue,
  detectLoginKind,
  queueLoginKind,
  runInstall,
} from "../../src/install/installer.js";
import { createInstallModule } from "../../src/install/module.js";
import { parseAuthStatus } from "../../src/install/real.js";
import { parseAssistantConfig } from "../../src/policy/index.js";
import { createHarness } from "../helpers/cli-harness.js";
import { makeFakeEnv } from "./fakes.js";

function stored(bundle: ReturnType<typeof makeFakeEnv>): { assistant: { limits?: unknown } } {
  return JSON.parse(bundle.fs.files.get(bundle.env.configPath)?.content ?? "{}");
}

async function installVia(
  bundle: ReturnType<typeof makeFakeEnv>,
  interactive: boolean,
  answers: boolean[] = [],
) {
  const harness = createHarness({ interactive });
  harness.answers.push(...answers);
  const program = buildProgram(harness.deps, [createInstallModule(async () => bundle.env)]);
  const code = await runProgram(program, harness.deps, ["install"]);
  return { code, harness };
}

describe("AC-O-70 install and the daily dollar limit", () => {
  it("Given a subscription login and no config, When installing, Then limits.dailyBudgetUsd is written as null", async () => {
    const bundle = makeFakeEnv();
    bundle.claude.authMethod = "claude.ai";

    await runInstall(bundle.env, defaultInstallOptions());

    expect(stored(bundle).assistant.limits).toEqual({ dailyBudgetUsd: null });
  });

  it("Given an API-key login chosen, When installing, Then limits.dailyBudgetUsd is written as 5", async () => {
    const bundle = makeFakeEnv();

    await runInstall(bundle.env, defaultInstallOptions({ loginKind: "api-key" }));

    expect(stored(bundle).assistant.limits).toEqual({ dailyBudgetUsd: 5 });
  });

  it("Given an undetectable login without a terminal, When installing, Then nothing is written and the schema keeps 5", async () => {
    const bundle = makeFakeEnv();

    const { code, harness } = await installVia(bundle, false);

    expect(code).toBe(0);
    expect(harness.prompts).toEqual([]);
    expect(stored(bundle).assistant.limits).toBeUndefined();
  });

  it("Given an undetectable login in a terminal, When the owner answers yes, Then the limit is written as null", async () => {
    const bundle = makeFakeEnv();

    const { harness } = await installVia(bundle, true, [true]);

    expect(harness.prompts).toHaveLength(1);
    expect(stored(bundle).assistant.limits).toEqual({ dailyBudgetUsd: null });
  });

  it("Given an undetectable login in a terminal, When the owner answers no, Then the limit is written as 5", async () => {
    const bundle = makeFakeEnv();

    await installVia(bundle, true, [false]);

    expect(stored(bundle).assistant.limits).toEqual({ dailyBudgetUsd: 5 });
  });

  it("Given a detected subscription in a terminal, When installing, Then nothing is asked", async () => {
    const bundle = makeFakeEnv();
    bundle.claude.authMethod = "claude.ai";

    const { harness } = await installVia(bundle, true);

    expect(harness.prompts).toEqual([]);
    expect(stored(bundle).assistant.limits).toEqual({ dailyBudgetUsd: null });
  });

  it("Given an existing config, When installing with a subscription login, Then the file is left untouched and the limit is never loosened", async () => {
    const bundle = makeFakeEnv();
    bundle.claude.authMethod = "claude.ai";
    const original = JSON.stringify({ assistant: { enabled: true } });
    await bundle.fs.writeText(bundle.env.configPath, original, 0o600);

    const { harness } = await installVia(bundle, true);

    expect(harness.prompts).toEqual([]);
    expect(bundle.fs.files.get(bundle.env.configPath)?.content).toBe(original);
  });

  it("Given a logged-out or other method, When detecting, Then the kind is unknown (never a guess)", async () => {
    const bundle = makeFakeEnv();
    bundle.claude.loggedIn = false;
    bundle.claude.authMethod = "claude.ai";
    expect(await detectLoginKind(bundle.env)).toBe("unknown");

    bundle.claude.loggedIn = true;
    bundle.claude.authMethod = "something-else";
    expect(await detectLoginKind(bundle.env)).toBe("unknown");

    bundle.claude.authMethod = null;
    expect(await detectLoginKind(bundle.env)).toBe("unknown");
  });

  it("Given the login kinds, Then the daily limit is null, 5 or absent", () => {
    expect(dailyBudgetFor("subscription")).toBeNull();
    expect(dailyBudgetFor("api-key")).toBe(5);
    expect(dailyBudgetFor("unknown")).toBeUndefined();
  });

  it("Given the auth status JSON, Then authMethod is read and a missing one is null", () => {
    expect(parseAuthStatus('{"loggedIn":true,"authMethod":"claude.ai"}').authMethod).toBe("claude.ai");
    expect(parseAuthStatus('{"loggedIn":true}').authMethod).toBeNull();
    expect(parseAuthStatus("Logged in as someone").authMethod).toBeUndefined();
  });
});

const queueOf = (backends: unknown[]) => parseAssistantConfig({ backends }).backends;
const HOME_ACCOUNT = { id: "home", kind: "claude-cli", configDir: null };

describe("the daily limit follows the whole account queue", () => {
  it("Given the default queue and a subscription login, When asked, Then the queue is a subscription and the limit is off", async () => {
    const bundle = makeFakeEnv();
    bundle.claude.authMethod = "claude.ai";

    expect(await queueLoginKind(bundle.env, defaultQueue())).toBe("subscription");
    expect(await dailyBudgetForQueue(bundle.env, defaultQueue())).toBeNull();
  });

  it("Given a queue with an entry paid per use next to a subscription account, When asked, Then the limit stays 5 even if the owner said subscription", async () => {
    const bundle = makeFakeEnv();
    bundle.claude.authMethod = "claude.ai";
    for (const paid of [
      { id: "gateway", kind: "ninerouter", model: "some-model" },
      { id: "local", kind: "openai-http", model: "some-model" },
    ]) {
      const queue = queueOf([HOME_ACCOUNT, paid]);

      expect(await queueLoginKind(bundle.env, queue), paid.kind).toBe("api-key");
      expect(await dailyBudgetForQueue(bundle.env, queue, "subscription"), paid.kind).toBe(5);
    }
  });

  it("Given a queue with an entry whose billing cannot be told, When asked, Then it is unknown, nothing is written and only an owner's answer decides", async () => {
    const bundle = makeFakeEnv();
    bundle.claude.authMethod = "claude.ai";
    const queue = queueOf([
      HOME_ACCOUNT,
      { id: "other", kind: "claude-cli", configDir: "/tmp/other-account" },
    ]);
    const agentQueue = queueOf([
      HOME_ACCOUNT,
      { id: "agent", kind: "agent-cli", workDir: "/tmp/agent-folder" },
    ]);

    expect(await queueLoginKind(bundle.env, queue)).toBe("unknown");
    expect(await dailyBudgetForQueue(bundle.env, queue)).toBeUndefined();
    expect(await queueLoginKind(bundle.env, agentQueue)).toBe("unknown");
    expect(await dailyBudgetForQueue(bundle.env, queue, "subscription")).toBeNull();
  });

  it("Given a login that is not a subscription, When the queue is the default one, Then it is unknown and the limit stays 5", async () => {
    const bundle = makeFakeEnv();
    bundle.claude.authMethod = "something-else";

    expect(await queueLoginKind(bundle.env, defaultQueue())).toBe("unknown");
    expect(await dailyBudgetForQueue(bundle.env, defaultQueue())).toBeUndefined();
  });

  it("Given an existing config and every kind of queue, When installing, Then the file is never given the key", async () => {
    const bundle = makeFakeEnv();
    bundle.claude.authMethod = "claude.ai";
    const original = JSON.stringify({ assistant: { enabled: true, limits: { runsPerHour: 7 } } });
    await bundle.fs.writeText(bundle.env.configPath, original, 0o600);

    await runInstall(bundle.env, defaultInstallOptions({ loginKind: "subscription", withAssistant: true }));

    const written = JSON.parse(bundle.fs.files.get(bundle.env.configPath)?.content ?? "{}");
    expect(written.assistant.limits).toEqual({ runsPerHour: 7 });
  });
});

describe("the yes or no question follows the language of the owner", () => {
  it("Given English, When the owner types y or yes in any case, Then it is a yes, and sim is not", () => {
    for (const typed of ["y", "Y", "yes", " YES "]) expect(isAffirmative(typed), typed).toBe(true);
    for (const typed of ["", "n", "no", "sim", "s", "yep"]) expect(isAffirmative(typed), typed).toBe(false);
  });

  it("Given Portuguese, When the owner types s or sim in any case, Then it is a yes, and yes is not", () => {
    withLocale("pt-BR", () => {
      for (const typed of ["s", "S", "sim", " SIM "]) expect(isAffirmative(typed), typed).toBe(true);
      for (const typed of ["", "n", "não", "nao", "y", "yes"])
        expect(isAffirmative(typed), typed).toBe(false);
    });
  });
});
