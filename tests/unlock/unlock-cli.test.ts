import { describe, expect, it } from "vitest";
import type { CliRegistrar } from "../../src/cli/program.js";
import { buildProgram, runProgram } from "../../src/cli/program.js";
import type { AssistantModuleDescriptor } from "../../src/core/agent-ports.js";
import { parseExpiry, registerUnlockCli, resolveGrantTarget } from "../../src/unlock/cli.js";
import { createHarness } from "../helpers/cli-harness.js";

const SESSION = "8f3c1d2e-0000-4000-8000-000000000000";
const MODULE = {
  name: "unlock",
  rpcRoutes: {},
  mcpTools: [],
  cliCommands: [registerUnlockCli],
} as unknown as AssistantModuleDescriptor<CliRegistrar>;

function setup(replies: Record<string, unknown> = {}) {
  const h = createHarness({ interactive: false });
  const calls: { method: string; input: unknown }[] = [];
  (h.deps.api as unknown as Record<string, unknown>).callModule = async (method: string, input: unknown) => {
    calls.push({ method, input });
    return replies[method] ?? {};
  };
  const run = async (...argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const deps = {
      ...h.deps,
      io: { ...h.deps.io, out: (t: string) => out.push(t), err: (t: string) => err.push(t) },
    };
    const code = await runProgram(buildProgram(deps, [MODULE]), deps, argv);
    return { code, out: out.join(""), err: err.join("") };
  };
  return { calls, run };
}

describe("wa unlock", () => {
  it("Given a session id and an expiry, when granting, then the grant route gets the session target and seconds", async () => {
    const { calls, run } = setup({
      unlockOwnerGrant: { record: { id: "u1" }, marker: "🔒 train · K7Q2" },
    });

    const r = await run("unlock", "grant", SESSION, "--expires", "24h");

    expect(r.code).toBe(0);
    expect(calls).toEqual([
      {
        method: "unlockOwnerGrant",
        input: { targetKind: "session", targetId: SESSION, expiresInSec: 86_400 },
      },
    ]);
    expect(r.out).toContain("🔒 train · K7Q2");
  });

  it("Given --kind, when granting, then the target is the run kind with no expiry", async () => {
    const { calls, run } = setup({ unlockOwnerGrant: { record: { id: "u2" }, marker: "m" } });

    await run("unlock", "grant", "--kind", "delegated");

    expect(calls[0]).toEqual({
      method: "unlockOwnerGrant",
      input: { targetKind: "run_kind", targetId: "delegated", expiresInSec: null },
    });
  });

  it("Given a bad kind, both a target and a kind, or a bad expiry, when granting, then usage error and no call", async () => {
    const { calls, run } = setup();

    const results = [
      await run("unlock", "grant", "--kind", "assistant"),
      await run("unlock", "grant", SESSION, "--kind", "vault"),
      await run("unlock", "grant", SESSION, "--expires", "soon"),
      await run("unlock", "grant"),
    ];

    expect(results.map((r) => r.code)).toEqual([2, 2, 2, 2]);
    expect(calls).toEqual([]);
  });

  it("Given the list route, when listing, then a table with the target is printed and empty says nothing is unlocked", async () => {
    const full = setup({
      unlockOwnerList: {
        unlocks: [
          {
            id: "u1",
            targetKind: "session",
            targetId: SESSION,
            expiresAt: null,
            grantedAt: 1,
            grantChannel: "cli",
            revokedAt: null,
          },
        ],
      },
    });
    const empty = setup({ unlockOwnerList: { unlocks: [] } });

    expect((await full.run("unlock", "list")).out).toContain(`session:${SESSION}`);
    expect((await empty.run("unlock", "list")).out).toContain("nothing is unlocked");
  });

  it("Given a ref or --all, when revoking, then the revoke route gets it; both or neither is a usage error", async () => {
    const { calls, run } = setup({ unlockOwnerRevoke: { revoked: 1 } });

    const byRef = await run("unlock", "revoke", SESSION);
    const all = await run("unlock", "revoke", "--all");
    const both = await run("unlock", "revoke", SESSION, "--all");
    const neither = await run("unlock", "revoke");

    expect(byRef.out).toContain("Revoked 1 unlock");
    expect(all.code).toBe(0);
    expect([both.code, neither.code]).toEqual([2, 2]);
    expect(calls).toEqual([
      { method: "unlockOwnerRevoke", input: { ref: SESSION } },
      { method: "unlockOwnerRevoke", input: { all: true } },
    ]);
  });

  it("Given duration strings, when parsing, then minutes, hours and days convert to seconds", () => {
    expect(parseExpiry("30m")).toBe(1800);
    expect(parseExpiry("7d")).toBe(604_800);
    expect(() => parseExpiry("1w")).toThrow();
    expect(resolveGrantTarget("morning-report", undefined)).toEqual({
      targetKind: "routine",
      targetId: "morning-report",
    });
  });
});
