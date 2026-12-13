import { CONTRACT_VERSION } from "@wa-agent/contracts";
import type { HealthResponse } from "../contracts/api.js";
import type { DaemonStatus } from "../contracts/ports.js";
import type { ActionContext } from "./context.js";

/** Health of the panel: the daemon (when it answers) and the ingest cursor. Nothing sensitive. */
export async function health(context: ActionContext): Promise<HealthResponse> {
  const daemon: DaemonStatus = await context.daemon
    .status()
    .catch(() => ({ reachable: false, state: null, selfChat: null, latestSeq: null }));
  const ingest = await context.repos.ingest.get();
  return {
    ok: true,
    version: context.version,
    contractVersion: CONTRACT_VERSION,
    daemon: { reachable: daemon.reachable, state: daemon.state },
    ingest: {
      lastSeq: ingest.lastSeq,
      lastBatchAt: ingest.lastBatchAt,
      lastError: ingest.lastError,
      backfilled: ingest.backfilled,
    },
  };
}
