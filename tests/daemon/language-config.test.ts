import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadDaemonConfig, savePolicyConfig } from "../../src/daemon/config.js";
import {
  applyLanguage,
  currentLanguage,
  readLanguage,
  readLanguageSync,
  saveLanguage,
} from "../../src/daemon/language-config.js";
import { resolveDaemonPaths } from "../../src/daemon/paths.js";
import { getLocale, setLocale } from "../../src/i18n/index.js";

let dir: string;
let previousEnv: string | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wa-lang-"));
  previousEnv = process.env.WA_AGENT_LANG;
  delete process.env.WA_AGENT_LANG;
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  if (previousEnv === undefined) delete process.env.WA_AGENT_LANG;
  else process.env.WA_AGENT_LANG = previousEnv;
  setLocale("en-US");
});
const paths = () => resolveDaemonPaths({ homeDir: dir });
const write = (value: unknown) => writeFileSync(paths().configPath, JSON.stringify(value));
const read = () => JSON.parse(readFileSync(paths().configPath, "utf8"));

describe("config.json language key", () => {
  it("Given language pt-BR, When loading the config, Then it is accepted and reported", async () => {
    write({ language: "pt-BR" });

    expect((await loadDaemonConfig(paths())).language).toBe("pt-BR");
  });

  it("Given a spelling alias such as pt, When loading the config, Then it is normalized to the locale", async () => {
    write({ language: "pt" });

    expect((await loadDaemonConfig(paths())).language).toBe("pt-BR");
  });

  it("Given no language key, When loading the config, Then language is undefined", async () => {
    write({ policy: {} });

    expect((await loadDaemonConfig(paths())).language).toBeUndefined();
  });

  it("Given an unsupported language, When loading the config, Then it fails naming the supported values", async () => {
    write({ language: "klingon" });

    await expect(loadDaemonConfig(paths())).rejects.toThrow(/language.*en-US, pt-BR/);
  });

  it("Given a language that is not a string, When loading the config, Then it fails the same way", async () => {
    write({ language: 7 });

    await expect(loadDaemonConfig(paths())).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("Given a language key, When the policy is saved, Then the language and the assistant keys survive", async () => {
    write({ language: "pt-BR", assistant: { enabled: false } });
    const policy = (await loadDaemonConfig(paths())).policy;

    await savePolicyConfig(paths(), policy);

    expect(read().language).toBe("pt-BR");
    expect(read().assistant).toEqual({ enabled: false });
  });
});

describe("saveLanguage", () => {
  it("Given no config file, When saving, Then it creates it with mode 0600 and only the language", async () => {
    await saveLanguage(paths(), "pt-BR");

    expect(read()).toEqual({ language: "pt-BR" });
    expect(statSync(paths().configPath).mode & 0o777).toBe(0o600);
  });

  it("Given other keys, When saving, Then every other key is kept, no temp file is left and the approved snapshot is not touched", async () => {
    write({ policy: { mode: "readonly" }, assistant: { enabled: true }, language: "pt-BR" });
    const approved = join(dir, "config.approved.json");

    await saveLanguage(paths(), "en-US");

    expect(read()).toEqual({ policy: { mode: "readonly" }, assistant: { enabled: true }, language: "en-US" });
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    expect(existsSync(approved)).toBe(false);
  });

  it("Given a file that is not valid JSON, When saving, Then it refuses and leaves the file as it was", async () => {
    writeFileSync(paths().configPath, "{ broken");

    await expect(saveLanguage(paths(), "pt-BR")).rejects.toMatchObject({ code: "INVALID_INPUT" });

    expect(readFileSync(paths().configPath, "utf8")).toBe("{ broken");
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});

describe("readLanguage", () => {
  it("Given a missing or broken file, When reading, Then it returns undefined instead of throwing", async () => {
    expect(await readLanguage(paths())).toBeUndefined();
    expect(readLanguageSync(paths())).toBeUndefined();
    writeFileSync(paths().configPath, "{ broken");
    expect(await readLanguage(paths())).toBeUndefined();
    expect(readLanguageSync(paths())).toBeUndefined();
  });

  it("Given an unsupported value, When reading, Then the raw value is returned so the doctor can report it", async () => {
    write({ language: "klingon" });

    expect(await readLanguage(paths())).toBe("klingon");
    expect(readLanguageSync(paths())).toBe("klingon");
  });
});

describe("applyLanguage", () => {
  it("Given env, config and default, When applying, Then env beats config and config beats the default", () => {
    expect(applyLanguage(undefined).from).toBe("default");
    expect(getLocale()).toBe("en-US");

    expect(applyLanguage("pt-BR")).toMatchObject({ locale: "pt-BR", from: "config" });
    expect(getLocale()).toBe("pt-BR");

    process.env.WA_AGENT_LANG = "en";
    expect(applyLanguage("pt-BR")).toMatchObject({ locale: "en-US", from: "env" });
    expect(getLocale()).toBe("en-US");
  });

  it("Given an unsupported env value, When picking, Then it is ignored, reported and the config applies", () => {
    process.env.WA_AGENT_LANG = "klingon";

    expect(currentLanguage("pt-BR")).toEqual({ locale: "pt-BR", from: "config", invalid: ["klingon"] });
  });
});
