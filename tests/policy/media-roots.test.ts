import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadPolicyConfig, updatePolicyConfig } from "../../src/daemon/config.js";
import { resolveDaemonPaths } from "../../src/daemon/paths.js";
import { parsePolicyConfig } from "../../src/policy/config-schema.js";
import { canonicalizeMediaRoots, overlapsProtectedDirs } from "../../src/policy/media-roots.js";

let base: string;
let state: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "wa-roots-")));
  state = join(base, "state");
  mkdirSync(join(state, "auth"), { recursive: true });
  mkdirSync(join(state, "outbox"));
  mkdirSync(join(base, "share"));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("mediaRoots must be absolute", () => {
  it("given a relative root, when parsing the policy, then it is rejected naming the field", () => {
    expect(() => parsePolicyConfig({ mediaRoots: ["relative/dir"] }, { stateDir: state })).toThrow(
      /policy\.mediaRoots\.0.*absolute/,
    );
    expect(() => parsePolicyConfig({ mediaRoots: ["~/pics"] }, { stateDir: state })).toThrow(/absolute/);
  });
});

describe("mediaRoots canonicalization and protected directories", () => {
  it("given a symlinked root, when canonicalizing, then the real path replaces it", async () => {
    symlinkSync(join(base, "share"), join(base, "link"));
    expect(await canonicalizeMediaRoots([join(base, "link")], state)).toEqual([join(base, "share")]);
  });

  it("given a root that does not exist yet, when canonicalizing, then it is kept resolved", async () => {
    expect(await canonicalizeMediaRoots([join(base, "later", "..", "later2")], state)).toEqual([
      join(base, "later2"),
    ]);
  });

  it("given the state dir, an ancestor of it, auth or something inside auth, when canonicalizing, then each is refused", async () => {
    for (const root of [state, base, join(state, "auth"), join(state, "auth", "keys"), "/"]) {
      await expect(canonicalizeMediaRoots([root], state), root).rejects.toMatchObject({
        code: "INVALID_INPUT",
      });
    }
  });

  it("given a symlink that points at the state dir, when canonicalizing, then it is refused after resolution", async () => {
    symlinkSync(state, join(base, "sneaky"));
    await expect(canonicalizeMediaRoots([join(base, "sneaky")], state)).rejects.toThrow(/state directory/);
  });

  it("given outbox inside the state dir and a sibling share, when canonicalizing, then both are fine", async () => {
    expect(await canonicalizeMediaRoots([join(state, "outbox"), join(base, "share")], state)).toEqual([
      join(state, "outbox"),
      join(base, "share"),
    ]);
  });

  it("given roots, when checking overlap with the protected dirs, then only state/auth overlaps count", () => {
    expect(overlapsProtectedDirs(state, state)).toBe(true);
    expect(overlapsProtectedDirs(base, state)).toBe(true);
    expect(overlapsProtectedDirs(join(state, "auth", "x"), state)).toBe(true);
    expect(overlapsProtectedDirs(join(state, "outbox"), state)).toBe(false);
    expect(overlapsProtectedDirs(join(base, "share"), state)).toBe(false);
  });
});

describe("config load and update apply the checks", () => {
  it("given a config.json with the state dir as media root, when loading, then it fails naming mediaRoots", async () => {
    const paths = resolveDaemonPaths({ homeDir: state });
    await updatePolicyConfig(paths, { mode: "readonly" });
    const { writeFileSync } = await import("node:fs");
    writeFileSync(paths.configPath, JSON.stringify({ policy: { mediaRoots: [state] } }));
    await expect(loadPolicyConfig(paths)).rejects.toThrow(/policy\.mediaRoots/);
  });

  it("given a symlinked root in config.json, when loading, then the canonical path is returned", async () => {
    const paths = resolveDaemonPaths({ homeDir: state });
    symlinkSync(join(base, "share"), join(base, "link"));
    const { writeFileSync } = await import("node:fs");
    writeFileSync(paths.configPath, JSON.stringify({ policy: { mediaRoots: [join(base, "link")] } }));
    expect((await loadPolicyConfig(paths)).mediaRoots).toEqual([join(base, "share")]);
  });

  it("given an update that sets a forbidden root, when saving, then it is refused and nothing is written", async () => {
    const paths = resolveDaemonPaths({ homeDir: state });
    await expect(updatePolicyConfig(paths, { mediaRoots: [base] })).rejects.toThrow(/policy\.mediaRoots/);
  });
});
