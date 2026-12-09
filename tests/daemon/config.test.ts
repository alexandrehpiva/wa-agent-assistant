import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadPolicyConfig, updatePolicyConfig } from "../../src/daemon/config.js";
import { resolveDaemonPaths } from "../../src/daemon/paths.js";

let dir: string | undefined;
function paths() {
  dir = mkdtempSync(join(tmpdir(), "wa-"));
  return resolveDaemonPaths({ homeDir: dir });
}
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe("daemon paths and config", () => {
  it("given WA_AGENT_HOME, when resolving paths, then everything lives under it", () => {
    const p = resolveDaemonPaths({ env: { WA_AGENT_HOME: "/tmp/x-wa" } });
    expect(p.stateDir).toBe("/tmp/x-wa");
    expect(p.socketPath).toBe("/tmp/x-wa/daemon.sock");
    expect(p.dbPath).toBe("/tmp/x-wa/db.sqlite");
  });

  it("given a state path too long for a unix socket, when resolving, then it explains how to fix it", () => {
    expect(() => resolveDaemonPaths({ homeDir: `/tmp/${"a".repeat(120)}` })).toThrow(/WA_AGENT_HOME/);
  });

  it("given no config.json, when loading, then safe defaults apply", async () => {
    const p = paths();
    expect(await loadPolicyConfig(p)).toMatchObject({
      mode: "readonly",
      allowedRecipients: [],
      allowGroups: false,
    });
  });

  it("given a partial update, when saving, then it merges rateLimits, writes 0600 atomically and leaves no temp file", async () => {
    const p = paths();
    const updated = await updatePolicyConfig(p, { mode: "draft", rateLimits: { perMinute: 2 } });
    expect(updated.mode).toBe("draft");
    expect(updated.rateLimits.perHour).toBe(60);
    expect(statSync(p.configPath).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir ?? "").filter((f) => f.endsWith(".tmp"))).toEqual([]);
    expect((await loadPolicyConfig(p)).rateLimits.perMinute).toBe(2);
  });

  it("given an invalid update, when saving, then it throws and the file is unchanged", async () => {
    const p = paths();
    await updatePolicyConfig(p, { mode: "interact" });
    const before = readFileSync(p.configPath, "utf8");
    await expect(updatePolicyConfig(p, { allowedRecipients: ["*"] })).rejects.toThrow(/wildcard/);
    expect(readFileSync(p.configPath, "utf8")).toBe(before);
  });

  it("given an unknown top-level key, when loading, then the error names the key and the allowed ones", async () => {
    const p = paths();
    writeFileSync(p.configPath, JSON.stringify({ polcy: {} }));
    await expect(loadPolicyConfig(p)).rejects.toThrow(/polcy.*Allowed top-level keys: policy/);
  });

  it("given an unknown policy key, when loading, then it is rejected", async () => {
    const p = paths();
    writeFileSync(p.configPath, JSON.stringify({ policy: { modee: "send" } }));
    await expect(loadPolicyConfig(p)).rejects.toThrow(/modee/);
  });

  it("given invalid JSON, when loading, then the error says so", async () => {
    const p = paths();
    writeFileSync(p.configPath, "{oops");
    await expect(loadPolicyConfig(p)).rejects.toThrow(/not valid JSON/);
  });
});
