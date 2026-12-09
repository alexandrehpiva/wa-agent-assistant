import { describe, expect, it } from "vitest";
import { createDelegationProcessLookup, type StartedRunRow } from "../../src/unlock/process-lookup.js";

const row = (over: Partial<StartedRunRow>): StartedRunRow => ({
  pid: 4100,
  pidStarted: "Sat Nov 21 10:00:00 2026",
  targetSessionId: "sess-1",
  unlocked: true,
  ...over,
});
// Synthetic probe: pid 4100 now belongs to another program (different start token).
const probe = (current: Record<number, string>) => ({
  alive: async (pid: number, token: string | null) =>
    pid in current && (token === null || current[pid] === token),
});

describe("delegation process lookup", () => {
  it("Given a pid reused by another program, when revoking the session, then it is not returned", async () => {
    const lookup = createDelegationProcessLookup({
      listStarted: () => [row({})],
      probe: probe({ 4100: "Sun Nov 22 09:00:00 2026" }),
      selfPid: 1,
    });
    expect(await lookup.pidsFor({ kind: "session", id: "sess-1" })).toEqual([]);
  });
  it("Given the same process still alive, when revoking the session, then its pid is returned", async () => {
    const lookup = createDelegationProcessLookup({
      listStarted: () => [row({}), row({ pid: 4200, targetSessionId: "sess-2" })],
      probe: probe({ 4100: "Sat Nov 21 10:00:00 2026", 4200: "Sat Nov 21 10:00:00 2026" }),
      selfPid: 1,
    });
    expect(await lookup.pidsFor({ kind: "session", id: "sess-1" })).toEqual([4100]);
  });
  it.each([0, 1, -5, 3.5, null])(
    "Given the implausible pid %s, when revoking, then it is never returned",
    async (pid) => {
      const lookup = createDelegationProcessLookup({
        listStarted: () => [row({ pid: pid as number | null, pidStarted: null })],
        probe: { alive: async () => true },
        selfPid: 99999,
      });
      expect(await lookup.pidsFor({ kind: "run_kind", id: "any" })).toEqual([]);
    },
  );
  it("Given a revoke by run kind, when one run launched under bypass and another as auto, then only the bypass one is returned", async () => {
    const lookup = createDelegationProcessLookup({
      listStarted: () => [row({ pid: 4100 }), row({ pid: 4200, unlocked: false })],
      probe: { alive: async () => true },
      selfPid: 1,
    });
    expect(await lookup.pidsFor({ kind: "run_kind", id: "delegated" })).toEqual([4100]);
    expect(await lookup.pidsFor({ kind: "session", id: "sess-1" })).toEqual([4100]);
  });
  it("Given the daemon's own pid, when revoking by run kind, then it is never returned", async () => {
    const lookup = createDelegationProcessLookup({
      listStarted: () => [row({ pid: 777 })],
      probe: { alive: async () => true },
      selfPid: 777,
    });
    expect(await lookup.pidsFor({ kind: "run_kind", id: "x" })).toEqual([]);
  });
});
