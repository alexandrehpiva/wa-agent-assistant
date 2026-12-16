/** The panel as the destination of the owner-request mirror: the same local address and agent token the tools use. */
import { processEnv } from "../core/env.js";
import { PANEL_TIMEOUT_MS, PanelClient } from "./client.js";
import { loadPanelEndpoint } from "./config.js";
import type { OwnerRequestSink } from "./owner-request-mirror.js";

/**
 * The connection file is read on every call, so installing, removing or restarting the panel needs no restart of the
 * daemon; a panel that is not there makes the call fail and the mirror tries again on its next round.
 */
export function createPanelOwnerRequestSink(env: () => NodeJS.ProcessEnv = processEnv): OwnerRequestSink {
  const client = (): PanelClient =>
    new PanelClient(
      loadPanelEndpoint(env()),
      PANEL_TIMEOUT_MS,
      AbortSignal.timeout(PANEL_TIMEOUT_MS),
      "assistant",
    );
  return {
    open: async (request) => {
      await client().openOwnerRequest(request);
    },
    settle: async (request) => {
      await client().settleOwnerRequest(request);
    },
  };
}
