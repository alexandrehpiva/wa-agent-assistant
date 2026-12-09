import { describe, expect, it } from "vitest";
import { bootstrapConfig } from "../../src/install/bootstrap.js";
import { makeFakeEnv } from "./fakes.js";

describe("bootstrapConfig", () => {
  it("Given no config when bootstrapping then config is 0600 with the assistant off and dirs are 0700", async () => {
    const { env, fs } = makeFakeEnv();
    const result = await bootstrapConfig(env, { withAssistant: false });
    const file = fs.files.get(env.configPath);
    expect(file?.mode).toBe(0o600);
    expect(JSON.parse(file?.content ?? "{}")).toEqual({ assistant: { enabled: false } });
    expect(fs.dirs.get(env.stateDir)).toBe(0o700);
    expect(fs.dirs.get(`${env.stateDir}/assistant/workspace`)).toBe(0o700);
    expect(result.assistantEnabled).toBe(false);
  });

  it("Given --with-assistant when bootstrapping then the assistant is enabled and other keys are preserved", async () => {
    const { env, fs } = makeFakeEnv();
    await fs.writeText(env.configPath, JSON.stringify({ policy: { mode: "readonly" } }), 0o644);
    const result = await bootstrapConfig(env, { withAssistant: true });
    const parsed = JSON.parse(fs.files.get(env.configPath)?.content ?? "{}");
    expect(parsed.policy).toEqual({ mode: "readonly" });
    expect(parsed.assistant.enabled).toBe(true);
    expect(fs.files.get(env.configPath)?.mode).toBe(0o600);
    expect(result.assistantEnabled).toBe(true);
  });

  it("Given an existing config without the flag then it is left untouched", async () => {
    const { env, fs } = makeFakeEnv();
    const original = JSON.stringify({ assistant: { enabled: true } });
    await fs.writeText(env.configPath, original, 0o600);
    fs.writes.length = 0;
    await bootstrapConfig(env, { withAssistant: false });
    expect(fs.writes).toEqual([]);
    expect(fs.files.get(env.configPath)?.content).toBe(original);
  });

  it("Given an invalid config when bootstrapping then it fails closed without overwriting", async () => {
    const { env, fs } = makeFakeEnv();
    await fs.writeText(env.configPath, "{not json", 0o600);
    await expect(bootstrapConfig(env, { withAssistant: true })).rejects.toThrow(/not valid JSON/);
    expect(fs.files.get(env.configPath)?.content).toBe("{not json");
    await fs.writeText(env.configPath, JSON.stringify({ assistant: { bogus: 1 } }), 0o600);
    await expect(bootstrapConfig(env, { withAssistant: true })).rejects.toThrow();
  });
});
