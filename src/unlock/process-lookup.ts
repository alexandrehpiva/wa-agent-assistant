/**
 * Resolves the processes of an unlock target. Before returning a pid for `kill(-pid)`, it checks that the pid is
 * plausible (`> 1`, never init nor the daemon's group) and that the live process is the same one the daemon
 * launched (start token stored on the delegation row): a pid reused by another program is not killed.
 */
import type { ProcessLookup } from "./service.js";

export interface StartedRunRow {
  pid: number | null;
  pidStarted: string | null;
  targetSessionId: string | null;
  /** The run launched under bypass (recorded when the profile was built). Revoking kills only these. */
  unlocked: boolean;
}

export interface LiveProbe {
  alive(pid: number, token: string | null): Promise<boolean>;
}

export function createDelegationProcessLookup(deps: {
  listStarted(): StartedRunRow[];
  probe: LiveProbe;
  /** The daemon's own pid: never becomes a target. */
  selfPid?: number;
}): ProcessLookup {
  return {
    async pidsFor(target) {
      const out: number[] = [];
      for (const row of deps.listStarted()) {
        const pid = row.pid;
        if (pid === null || !Number.isInteger(pid) || pid <= 1) continue;
        if (pid === (deps.selfPid ?? process.pid)) continue;
        // Revoking an unlock only interrupts what was born under bypass; an `auto` run has nothing to lose.
        if (!row.unlocked) continue;
        if (target.kind === "session") {
          if (row.targetSessionId !== target.id) continue;
        } else if (target.kind !== "run_kind") continue;
        if (await deps.probe.alive(pid, row.pidStarted)) out.push(pid);
      }
      return out;
    },
  };
}
