/**
 * The `web-channel` module: the `chat*` RPC routes and the `GET /stream/chat-events` stream that the panel calls to talk
 * to the assistant (spec 1.5). The panel acts as the command-line actor, and that is the only actor every route accepts:
 * the assistant, its sessions and the MCP clients are refused by the server before a route runs, and the module declares
 * no MCP tool, so the model has no way to even name one. The routes are late bound to the service the runtime builds
 * when it starts; without one they fail closed. Every output is read through the contract schema before it leaves, so
 * what the panel gets is exactly what the contract says.
 *
 * Reserved, not implemented here: the file routes (phase 5), the pin routes (phase 5) and the summary routes (phase 6).
 * `RESERVED_CHAT_RPC` keeps their names so nothing else takes them; a test fails if a contract method is neither served
 * nor reserved.
 */
import {
  CHAT_RPC,
  CHAT_RPC_INPUT_SCHEMAS,
  CHAT_RPC_OUTPUT_SCHEMAS,
  type ChatRpcMethod,
  chatEventsStreamQuerySchema,
} from "@wa-agent/contracts";
import type { z } from "zod";
import type { AssistantModuleDescriptor, ModuleRpcRoute, ModuleStreamRoute } from "../core/agent-ports.js";
import { WaError } from "../core/types.js";
import type { WebChannelService } from "./service.js";
import { chatRefusal } from "./types.js";

let bound: WebChannelService | null = null;

/** The runtime binds the service when it starts and unbinds it when it stops. */
export function bindWebChannel(service: WebChannelService | null): void {
  bound = service;
}

function service(): WebChannelService {
  if (!bound) {
    // No reason on purpose: the panel reads "method without reason" as "the assistant is not available now".
    throw new WaError("UNSUPPORTED", "The web channel is not available: the assistant is not running.");
  }
  return bound;
}

/** The only actor these routes accept. */
export const WEB_CHANNEL_ACTORS = ["cli"] as const;

/** Methods of the contract that this module reserves and does not serve yet. */
export const RESERVED_CHAT_RPC: readonly ChatRpcMethod[] = [
  CHAT_RPC.fileList,
  CHAT_RPC.fileLink,
  CHAT_RPC.fileCleanup,
  CHAT_RPC.pin,
  CHAT_RPC.unpin,
  CHAT_RPC.summaryGet,
  CHAT_RPC.summarySet,
  CHAT_RPC.summaryClear,
];

const route = <M extends ChatRpcMethod>(
  method: M,
  call: (input: never) => Promise<unknown> | unknown,
): ModuleRpcRoute => ({
  schema: CHAT_RPC_INPUT_SCHEMAS[method],
  actors: WEB_CHANNEL_ACTORS,
  call: async (input) => CHAT_RPC_OUTPUT_SCHEMAS[method].parse(await call(input as never)),
});

/** A handler with its input typed by the method's schema. */
type Handler<M extends ChatRpcMethod> = (
  input: z.infer<(typeof CHAT_RPC_INPUT_SCHEMAS)[M]>,
) => Promise<unknown> | unknown;
const served = <M extends ChatRpcMethod>(method: M, handler: Handler<M>): [M, ModuleRpcRoute] => [
  method,
  route(method, handler as (input: never) => Promise<unknown> | unknown),
];

const rpcRoutes: Record<string, ModuleRpcRoute> = Object.fromEntries([
  served(CHAT_RPC.send, (input) => service().send(input)),
  served(CHAT_RPC.history, (input) => service().history(input)),
  served(CHAT_RPC.search, (input) => service().search(input)),
  served(CHAT_RPC.state, () => service().state()),
  served(CHAT_RPC.commands, () => service().commands()),
  served(CHAT_RPC.cancel, () => service().cancel()),
  served(CHAT_RPC.approvalDecide, (input) => service().decideApproval(input)),
  served(CHAT_RPC.gateSubmit, (input) => service().submitGateCode(input)),
  served(CHAT_RPC.newConversation, () => service().newConversation()),
  served(CHAT_RPC.presence, (input) => service().presence(input)),
]);

/** Names of the RPC methods this module serves. */
export const SERVED_CHAT_RPC: readonly string[] = Object.keys(rpcRoutes);

const eventsStream: ModuleStreamRoute = {
  actors: WEB_CHANNEL_ACTORS,
  open: (ctx) => {
    const query = chatEventsStreamQuerySchema.safeParse(Object.fromEntries(ctx.query));
    if (!query.success) throw chatRefusal("invalid_input", "The query of the event stream is not valid.");
    return service().openEventStream(query.data.after ?? null);
  },
};

export const webChannelModule: AssistantModuleDescriptor = {
  name: "web-channel",
  rpcRoutes,
  streamRoutes: { "chat-events": eventsStream },
  mcpTools: [],
  cliCommands: [],
};
