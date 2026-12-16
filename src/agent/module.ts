/**
 * Descriptor of the assistant module (`agentModule`): `agent*` routes, the `wa_agent_status` MCP tool and the
 * `wa agent ...` commands. The routes resolve the runtime through a late binding (`bindAgent`), because
 * `agent.sqlite` only exists after the runtime starts; without a runtime they fail closed. Every route declares
 * the accepted actors: anything that changes state or injects an event is the owner's only (`cli`).
 */
import { agentTurnStatsInputSchema } from "@wa-agent/contracts";
import { z } from "zod";
import type { CliRegistrar } from "../cli/program.js";
import type {
  AssistantApi,
  AssistantModuleDescriptor,
  ModuleMcpTool,
  ModuleRpcRoute,
} from "../core/agent-ports.js";
import { type ActorKind, WaError } from "../core/types.js";
import { registerAgentCli } from "./cli.js";

/** Input of `agentSimulate`: the contract fields plus E2E test hooks (age, forwarded, repeated id). */
export interface SimulateInput {
  text?: string;
  audioPath?: string;
  replyMode?: "self_chat" | "capture";
  /**
   * `false` answers as soon as the request is admitted (the decision), without waiting for the run to end. The
   * default (wait for the whole run) is what the CLI and the tests rely on.
   */
  wait?: boolean;
  /** Test hook: how old the message is, in seconds (old-message rule). */
  ageSec?: number;
  /** Test hook: simulates a forwarded message (must never trigger). */
  forwarded?: boolean;
  /** Test hook: reuses a `sim:` id to prove deduplication. */
  messageId?: string;
}

export interface AgentRuntimeApi extends AssistantApi {
  agentSimulate(input: SimulateInput): ReturnType<AssistantApi["agentSimulate"]>;
}

const emptyInput = z.strictObject({});
const pauseInput = z.strictObject({ reason: z.string().max(200).optional() });
const catchUpInput = z.strictObject({ sinceMs: z.number().int().min(0).optional() });
const limitInput = z.strictObject({ limit: z.number().int().min(1).max(500).optional() });
const tracesInput = z.strictObject({
  sinceMs: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(500).optional(),
  runId: z.string().min(1).max(80).optional(),
});
const simulateInput = z
  .strictObject({
    text: z.string().min(1).max(20_000).optional(),
    audioPath: z.string().min(1).max(4096).optional(),
    replyMode: z.enum(["self_chat", "capture"]).optional(),
    wait: z.boolean().optional(),
    ageSec: z.number().int().min(0).max(31_536_000).optional(),
    forwarded: z.boolean().optional(),
    messageId: z
      .string()
      .regex(/^sim:[A-Za-z0-9-]{1,64}$/)
      .optional(),
  })
  .refine((v) => (v.text === undefined) !== (v.audioPath === undefined), {
    message: "Provide exactly one of `text` or `audioPath`.",
  });

const READERS: readonly ActorKind[] = ["cli", "mcp", "assistant"];
const HUMAN_ONLY: readonly ActorKind[] = ["cli"];

export function createAgentModule(resolve: () => AgentRuntimeApi): AssistantModuleDescriptor<CliRegistrar> {
  const route = <S extends z.ZodType>(
    schema: S,
    actors: readonly ActorKind[],
    call: (input: z.infer<S>) => Promise<unknown> | unknown,
  ): ModuleRpcRoute => ({ schema, actors, call: async (input) => call(input as z.infer<S>) });

  const rpcRoutes: Record<string, ModuleRpcRoute> = {
    agentStatus: route(emptyInput, READERS, () => resolve().agentStatus()),
    agentPause: route(pauseInput, HUMAN_ONLY, (i) =>
      resolve().agentPause(i.reason === undefined ? {} : { reason: i.reason }),
    ),
    /** The human gate (a dialog on the Mac) is applied inside the runtime, in `resume`. */
    agentResume: route(emptyInput, HUMAN_ONLY, () => resolve().agentResume()),
    agentKill: route(emptyInput, HUMAN_ONLY, () => resolve().agentKill()),
    agentCatchUp: route(catchUpInput, HUMAN_ONLY, (i) =>
      resolve().agentCatchUp(i.sinceMs === undefined ? {} : { sinceMs: i.sinceMs }),
    ),
    agentSimulate: route(simulateInput, HUMAN_ONLY, (i) => resolve().agentSimulate(i)),
    agentRuns: route(limitInput, HUMAN_ONLY, (i) => resolve().agentRuns(i)),
    agentTraces: route(tracesInput, HUMAN_ONLY, (i) => resolve().agentTraces(i)),
    agentApprovals: route(limitInput, HUMAN_ONLY, (i) => resolve().agentApprovals(i)),
    /** The duty measurement the panel reads for its health screen: turns with no text. The owner's `cli` only. */
    agentTurnStats: route(agentTurnStatsInputSchema, HUMAN_ONLY, (i) => resolve().agentTurnStats(i)),
  };

  const mcpTools: ModuleMcpTool[] = [
    {
      name: "wa_agent_status",
      title: "Assistant status",
      description:
        "Show whether the assistant is enabled, paused or running, the queue depth and pending approvals.",
      inputSchema: emptyInput,
      rpcMethod: "agentStatus",
      profiles: ["full", "readonly", "assistant"],
      annotations: { readOnlyHint: true },
    },
  ];

  return { name: "agent", rpcRoutes, mcpTools, cliCommands: [registerAgentCli] };
}

// ---- late binding to the runtime -----------------------------------------------------------

let bound: AgentRuntimeApi | null = null;

/** Called by the runtime when it starts. */
export function bindAgent(api: AgentRuntimeApi): void {
  bound = api;
}

/** Called on `stop()`: the routes refuse again instead of using a stopped runtime. */
export function unbindAgent(): void {
  bound = null;
}

/** Default descriptor (runtime bound through `bindAgent`). */
export const agentModule: AssistantModuleDescriptor<CliRegistrar> = createAgentModule(() => {
  if (!bound) throw new WaError("INTERNAL", "The assistant is not running (assistant.enabled is false?).");
  return bound;
});
