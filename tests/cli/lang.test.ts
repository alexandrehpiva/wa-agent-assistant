import { afterEach, describe, expect, it } from "vitest";
import type { CliDeps, LanguageAccess } from "../../src/cli/context.js";
import { languageCheck, runDoctor } from "../../src/cli/doctor.js";
import { buildProgram, runProgram } from "../../src/cli/program.js";
import { getLocale, setLocale } from "../../src/i18n/index.js";
import { createHarness } from "../helpers/cli-harness.js";

afterEach(() => setLocale("en-US"));

function setup(
  sources: { env?: string; config?: string } = {},
  reload: { reloaded: boolean; reloadError?: string } = { reloaded: true },
) {
  const h = createHarness({ interactive: false });
  const saved: string[] = [];
  const state = { config: sources.config as string | undefined };
  const language: LanguageAccess = {
    configPath: "/tmp/wa/config.json",
    read: async () => ({ env: sources.env, config: state.config }),
    save: async (locale) => {
      saved.push(locale);
      state.config = locale;
      return reload;
    },
  };
  const deps: CliDeps = { ...h.deps, language };
  let out = "";
  let err = "";
  deps.io = {
    ...deps.io,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
  };
  const run = async (...argv: string[]) => {
    out = "";
    err = "";
    const code = await runProgram(buildProgram(deps), deps, argv);
    return { code, out, err };
  };
  return { run, saved };
}

describe("wa lang", () => {
  it("Given nothing configured, When `wa lang`, Then it shows English from the default and the supported languages", async () => {
    const { run } = setup();

    const r = await run("lang");

    expect(r.code).toBe(0);
    expect(r.out).toContain("Language: English (en-US)");
    expect(r.out).toContain("Source: default");
    expect(r.out).toContain("Supported: en-US, pt-BR");
  });

  it("Given language pt-BR in the config, When `wa lang --json`, Then it reports pt-BR from config", async () => {
    const { run } = setup({ config: "pt-BR" });

    const r = await run("lang", "--json");

    expect(JSON.parse(r.out)).toMatchObject({
      language: "pt-BR",
      source: "config",
      supported: ["en-US", "pt-BR"],
      ignored: [],
    });
  });

  it("Given WA_AGENT_LANG and the config, When `wa lang`, Then the environment variable is the source", async () => {
    const { run } = setup({ env: "pt", config: "en-US" });

    const r = await run("lang");

    expect(r.out).toContain("WA_AGENT_LANG");
    expect(r.out).toContain("Português (pt-BR)");
  });

  it("Given an unsupported config value, When `wa lang`, Then it is listed as ignored", async () => {
    const { run } = setup({ config: "klingon" });

    const r = await run("lang");

    expect(r.out).toContain("Ignored unsupported value: klingon");
    expect(r.out).toContain("English (en-US)");
  });

  it("Given a running daemon, When `wa lang set pt`, Then it saves pt-BR, says it was applied and answers in Portuguese", async () => {
    const { run, saved } = setup();

    const r = await run("lang", "set", "pt");

    expect(r.code).toBe(0);
    expect(saved).toEqual(["pt-BR"]);
    expect(r.out).toContain("Idioma definido para Português (pt-BR).");
    expect(r.out).toContain("Aplicado ao daemon em execução.");
    expect(getLocale()).toBe("pt-BR");
  });

  it("Given no daemon, When `wa lang set en-US --json`, Then it saves and reports reloaded false", async () => {
    const { run, saved } = setup({ config: "pt-BR" }, { reloaded: false });

    const r = await run("lang", "set", "en-US", "--json");

    expect(saved).toEqual(["en-US"]);
    expect(JSON.parse(r.out)).toMatchObject({ language: "en-US", reloaded: false, envWins: false });
  });

  it("Given no daemon, When `wa lang set en`, Then the text says it applies on the next start", async () => {
    const { run } = setup({ config: "pt-BR" }, { reloaded: false });

    const r = await run("lang", "set", "en");

    expect(r.out).toContain("applies when it starts");
  });

  it("Given WA_AGENT_LANG is set, When `wa lang set pt-BR`, Then it saves but says the variable wins", async () => {
    const { run, saved } = setup({ env: "en-US" });

    const r = await run("lang", "set", "pt-BR");

    expect(saved).toEqual(["pt-BR"]);
    expect(r.out).toContain("WA_AGENT_LANG is set in the environment and wins over the file");
    expect(getLocale()).toBe("en-US");
  });

  it("Given the daemon fails to reload, When `wa lang set pt-BR`, Then the file is saved and the reason is shown", async () => {
    const { run } = setup({}, { reloaded: false, reloadError: "gate denied" });

    const r = await run("lang", "set", "pt-BR");

    expect(r.out).toContain(
      "did not reload the configuration: gate denied".replace(
        "did not reload the configuration",
        "não recarregou a configuração",
      ),
    );
  });

  it("Given an unsupported value, When `wa lang set klingon`, Then it is a usage error that lists the supported ones", async () => {
    const { run, saved } = setup();

    const r = await run("lang", "set", "klingon");

    expect(r.code).toBe(2);
    expect(saved).toEqual([]);
    expect(r.err).toContain("Supported: en-US, pt-BR");
  });
});

describe("doctor language check", () => {
  it("Given the default, When checked, Then it is ok and names the default as source", () => {
    const check = languageCheck({});

    expect(check).toMatchObject({ name: "Language", status: "ok" });
    expect(check.detail).toBe("English (en-US) (source: default)");
  });

  it("Given pt-BR in the config, When checked, Then it is ok and names the config key", () => {
    expect(languageCheck({ config: "pt-BR" }).detail).toContain(
      'Português (pt-BR) (source: "language" key in config.json)',
    );
  });

  it("Given unsupported values in the environment and the config, When checked, Then it warns that they were ignored", () => {
    const check = languageCheck({ env: "klingon", config: "elvish" });

    expect(check.status).toBe("warn");
    expect(check.detail).toContain("klingon, elvish");
    expect(check.detail).toContain("Using English (en-US)");
    expect(check.fix).toContain("en-US, pt-BR");
  });

  it("Given a doctor environment with the language source, When running the doctor, Then the language line is included", async () => {
    const h = createHarness();
    const checks = await runDoctor({ ...h.deps.doctorEnv, language: async () => ({ config: "pt-BR" }) });

    expect(checks.find((c) => c.name === "Language")?.status).toBe("ok");
  });
});
