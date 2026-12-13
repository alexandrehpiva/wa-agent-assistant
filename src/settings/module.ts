/**
 * The `settings` module: the RPC routes the panel calls to read and change the assistant's adjustable limits
 * (`assistantConfigGet`, `assistantConfigPropose`, `assistantConfigConfirm`, `assistantConfigCancel`) and to read the
 * plan usage of the accounts (`accountUsage`).
 *
 * Actor rule: every route accepts the command-line actor (`cli`, the owner's own programs, the panel among them) and
 * NOTHING else. The assistant, its sessions and the MCP clients are refused by the server before the route runs, and the
 * module declares no MCP tool, so the model has no way to even name them. What a change may do is decided in
 * `service.ts` with the human gate's own table; the routes are late bound to it by the daemon.
 */
import {
  accountUsageInputSchema,
  assistantConfigCancelInputSchema,
  assistantConfigConfirmInputSchema,
  assistantConfigGetInputSchema,
  assistantConfigProposeInputSchema,
  SETTINGS_RPC,
} from "@wa-agent/contracts";
import type { z } from "zod";
import type { AssistantModuleDescriptor, ModuleRpcRoute } from "../core/agent-ports.js";
import { WaError } from "../core/types.js";
import type { SettingsService } from "./service.js";

let bound: SettingsService | null = null;

/** The daemon binds the service when it starts (and unbinds it when it stops). */
export function bindSettings(service: SettingsService | null): void {
  bound = service;
}

function service(): SettingsService {
  if (!bound) throw new WaError("INTERNAL", "The settings area is not available.");
  return bound;
}

/** The only actor these routes accept. */
export const SETTINGS_ACTORS = ["cli"] as const;

const route = <S extends z.ZodType>(
  schema: S,
  call: (input: z.infer<S>) => Promise<unknown>,
): ModuleRpcRoute => ({
  schema,
  actors: SETTINGS_ACTORS,
  call: async (input) => call(input as z.infer<S>),
});

export const settingsModule: AssistantModuleDescriptor = {
  name: "settings",
  rpcRoutes: {
    [SETTINGS_RPC.configGet]: route(assistantConfigGetInputSchema, () => service().get()),
    [SETTINGS_RPC.configPropose]: route(assistantConfigProposeInputSchema, (input) =>
      service().propose(input),
    ),
    [SETTINGS_RPC.configConfirm]: route(assistantConfigConfirmInputSchema, (input) =>
      service().confirm(input),
    ),
    [SETTINGS_RPC.configCancel]: route(assistantConfigCancelInputSchema, (input) => service().cancel(input)),
    [SETTINGS_RPC.accountUsage]: route(accountUsageInputSchema, () => service().accountUsage()),
  },
  mcpTools: [],
  cliCommands: [],
};
