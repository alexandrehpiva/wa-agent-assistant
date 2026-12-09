import { describe, expect, it } from "vitest";
import { RunRegistry } from "../../src/agent/run-registry.js";

describe("RunRegistry delegated cwd", () => {
  it("Given a delegated run begun with its cwd, when asked, then the cwd is returned; assistant runs have none", () => {
    const registry = new RunRegistry(() => false);
    registry.begin("r1", "sess-1", "/work/repo");
    registry.begin("r2");
    expect(registry.delegatedCwdOf("r1")).toBe("/work/repo");
    expect(registry.delegatedCwdOf("r2")).toBeNull();
    expect(registry.delegatedCwdOf("missing")).toBeNull();
  });
});
