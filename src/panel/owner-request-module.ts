/**
 * The `owner-requests` module: the routes the panel calls to read and decide what waits for the owner
 * (`ownerRequestDetail`, `ownerRequestDecide`, actor `cli` only: the panel acts as the owner, behind its cookie and origin
 * check) and the one the assistant calls to cancel the request the owner is adjusting with it
 * (`ownerRequestCancelForAdjust`, behind the tool `wa_owner_request_cancel`, actor `assistant` only).
 *
 * The routes belong to the daemon, not to the panel: they work with no panel installed. The runtime binds the hub when the
 * assistant starts; without one they fail closed.
 */
import {
  OWNER_REQUEST_RPC,
  OWNER_REQUEST_RPC_INPUT_SCHEMAS,
  OWNER_REQUEST_RPC_OUTPUT_SCHEMAS,
} from "@wa-agent/contracts";
import type { AssistantModuleDescriptor, ModuleRpcRoute } from "../core/agent-ports.js";
import { WaError } from "../core/types.js";
import type { OwnerRequestHub } from "./owner-request-hub.js";

let bound: OwnerRequestHub | null = null;

/** The runtime binds the hub when the assistant starts and unbinds it when it stops. */
export function bindOwnerRequestHub(hub: OwnerRequestHub | null): void {
  bound = hub;
}

function hub(): OwnerRequestHub {
  if (!bound)
    throw new WaError(
      "UNSUPPORTED",
      "Requests to the owner are not available: the assistant is not running.",
    );
  return bound;
}

const route = <M extends keyof typeof OWNER_REQUEST_RPC_INPUT_SCHEMAS>(
  method: M,
  actors: ModuleRpcRoute["actors"],
  call: (input: never, runId: string | null) => unknown,
): ModuleRpcRoute => ({
  schema: OWNER_REQUEST_RPC_INPUT_SCHEMAS[method],
  actors,
  call: async (input, ctx) =>
    OWNER_REQUEST_RPC_OUTPUT_SCHEMAS[method].parse(
      call(OWNER_REQUEST_RPC_INPUT_SCHEMAS[method].parse(input) as never, ctx.runId ?? null),
    ),
});

export const cancelTool = {
  name: "wa_owner_request_cancel",
  title: "Cancel the request the owner is adjusting with you",
  description:
    "Cancel the request the owner attached to this turn so he can adjust it with you (the prompt block <owner_request> names its key). It only accepts that key, only while the request is still open, and only for a tool approval or a confirmation of a send to a group; it cancels nothing else. The requester (the assistant run, a work session or an MCP client) receives, from the daemon itself, a fixed answer: the request was cancelled for adjustment, do not repeat the original, do not act alone, wait for a new request. Nothing is sent and nothing is approved. After it returns cancelled, open the new request the normal way with the owner's adjusted text; it asks him again. not_open means it had already ended (answered, expired or cancelled): then just open the new request.",
  rpcMethod: OWNER_REQUEST_RPC.cancelForAdjust,
  profiles: ["assistant"],
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
} as const;

export const ownerRequestsModule: AssistantModuleDescriptor = {
  name: "owner-requests",
  rpcRoutes: {
    [OWNER_REQUEST_RPC.detail]: route(OWNER_REQUEST_RPC.detail, ["cli"], (input) => ({
      detail: hub().detail((input as { key: string }).key),
    })),
    [OWNER_REQUEST_RPC.decide]: route(OWNER_REQUEST_RPC.decide, ["cli"], (input) =>
      hub().decide(input as Parameters<OwnerRequestHub["decide"]>[0]),
    ),
    [OWNER_REQUEST_RPC.cancelForAdjust]: route(
      OWNER_REQUEST_RPC.cancelForAdjust,
      ["assistant"],
      (input, runId) => hub().cancelForAdjust(runId, (input as { key: string }).key),
    ),
  },
  mcpTools: [
    {
      ...cancelTool,
      inputSchema: OWNER_REQUEST_RPC_INPUT_SCHEMAS[OWNER_REQUEST_RPC.cancelForAdjust],
    },
  ],
  cliCommands: [],
};
