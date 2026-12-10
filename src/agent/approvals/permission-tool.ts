/**
 * Permission tool `wa_agent_permission` (MCP server `wa-perm`).
 *
 * Claude Code calls it through `--permission-prompt-tool` with `{ tool_name, input, tool_use_id }` and expects
 * a text block with JSON `{"behavior":"allow","updatedInput":{...}}` or `{"behavior":"deny","message":"..."}`.
 * This module only TRANSLATES: it validates the payload, asks the `ApprovalService` for the decision and
 * formats the response. It never executes anything and never decides on its own.
 *
 * The `wa-perm` server (child process, one tool) is assembled by the integrator from the
 * `permissionServerDescriptor` descriptor and passed to the runner through the `permissionServer` option. The
 * child calls the `agentRequestPermission` route on the daemon with the run token (actor `assistant`); the
 * `runId` comes from the token, never from the model's payload.
 */
import { z } from "zod";
import type {
  ApprovalDecision,
  ApprovalService,
  AssistantModuleDescriptor,
  ModuleMcpTool,
  ModuleRpcRoute,
} from "../../core/agent-ports.js";
import { t } from "../../i18n/index.js";
import { PERMISSION_SERVER_NAME, PERMISSION_TOOL, PERMISSION_TOOL_NAME } from "../runner/launch-profile.js";
import type { ApprovalRequestOptions } from "./approval-service.js";
import { PERM_FAILURE, PERM_FAILURE_TEXT, type PermFailureClass } from "./perm-failures.js";

/** Tool input, matching the payload Claude Code sends (plus a cross-check against `_meta`). */
export const permissionToolInput = z.strictObject({
  tool_name: z.string().min(1).max(300),
  input: z.record(z.string(), z.unknown()),
  tool_use_id: z.string().min(1).max(200),
  /** `_meta["claudecode/toolUseId"]` of the MCP call, forwarded by the `wa-perm` child when present. */
  meta_tool_use_id: z.string().min(1).max(200).optional(),
});
export type PermissionToolInput = z.infer<typeof permissionToolInput>;

/** Response in the format Claude Code reads (always with `updatedInput` on allow). */
export type PermissionResponse =
  | { behavior: "allow"; updatedInput: Record<string, unknown> }
  | { behavior: "deny"; message: string };

function toResponse(decision: ApprovalDecision): PermissionResponse {
  if (decision.behavior === "allow") {
    const updated = decision.updatedInput;
    if (typeof updated === "object" && updated !== null && !Array.isArray(updated)) {
      return { behavior: "allow", updatedInput: updated as Record<string, unknown> };
    }
    return { behavior: "deny", message: t("approvalsFlow.permissionTool.unsupportedInput") };
  }
  return { behavior: "deny", message: decision.message };
}

/** Permission-step failure seen by the daemon route (class and identity, never content). */
export interface PermissionFailure {
  failure: PermFailureClass;
  runId: string | null;
}

/**
 * The real service accepts `ApprovalRequestOptions` (connection-close signal) and can record a failure;
 * the core `ApprovalService` port does not declare them, so they are optional here.
 */
type CallerAwareService = ApprovalService & {
  request(
    req: Parameters<ApprovalService["request"]>[0],
    options?: ApprovalRequestOptions,
  ): ReturnType<ApprovalService["request"]>;
  recordPermFailure?: (
    failure: PermFailureClass,
    info?: { runId?: string | null; toolName?: string },
  ) => void;
};

/** Daemon hooks for handling a permission request. */
export interface PermissionRequestOptions {
  /** Closing of the caller's connection: the service cancels (or orphans) the pending request. */
  signal?: AbortSignal;
  /** Called on each classified failure, in addition to what the service itself records. */
  onFailure?: (failure: PermissionFailure) => void;
  /** Briefly waits for the stream's `tool_use` to arrive before the request is judged. */
  beforeRequest?: (runId: string, toolUseId: string) => Promise<void>;
  /** Delegated session of the run, decided by the daemon (never by the request content). */
  delegatedSessionOf?: (runId: string) => string | null;
}

/**
 * Handles a permission request of run `runId`. Any defect (invalid payload, unknown run, internal error,
 * id that differs from `_meta`) becomes `deny`: fail closed.
 */
export async function handlePermissionRequest(
  service: ApprovalService,
  runId: string | null,
  raw: unknown,
  options: PermissionRequestOptions = {},
): Promise<PermissionResponse> {
  const aware = service as CallerAwareService;
  const fail = (failure: PermFailureClass, toolName?: string): PermissionResponse => {
    try {
      aware.recordPermFailure?.(failure, { runId, ...(toolName ? { toolName } : {}) });
      options.onFailure?.({ failure, runId });
    } catch {
      // Recording the failure never changes the response: it keeps denying.
    }
    return { behavior: "deny", message: PERM_FAILURE_TEXT[failure] };
  };
  if (!runId) return fail(PERM_FAILURE.tokenRevoked);
  const parsed = permissionToolInput.safeParse(raw);
  if (!parsed.success) return fail(PERM_FAILURE.payloadInvalid);
  const { tool_name, input, tool_use_id, meta_tool_use_id } = parsed.data;
  if (meta_tool_use_id !== undefined && meta_tool_use_id !== tool_use_id) {
    return fail(PERM_FAILURE.payloadInvalid, tool_name);
  }
  let beforeDone = false;
  try {
    await options.beforeRequest?.(runId, tool_use_id);
    const delegatedSessionId = options.delegatedSessionOf?.(runId) ?? null;
    beforeDone = true;
    return toResponse(
      await aware.request(
        {
          runId,
          toolUseId: tool_use_id,
          toolName: tool_name,
          input,
          ...(delegatedSessionId ? { context: { delegatedSessionId } } : {}),
        },
        options.signal ? { signal: options.signal } : {},
      ),
    );
  } catch {
    return fail(beforeDone ? PERM_FAILURE.other : PERM_FAILURE.hookFailed, tool_name);
  }
}

/** MCP result (`CallToolResult`) with the decision JSON in a text block. */
export function toMcpResult(response: PermissionResponse): { content: { type: "text"; text: string }[] } {
  return { content: [{ type: "text", text: JSON.stringify(response) }] };
}

export const PERMISSION_TOOL_DEFINITION: ModuleMcpTool = {
  name: PERMISSION_TOOL_NAME,
  title: "Ask the owner for permission",
  description:
    "Internal permission prompt used by Claude Code (--permission-prompt-tool). Not for the model to call: it only returns a decision for another tool call.",
  inputSchema: permissionToolInput,
  rpcMethod: "agentRequestPermission",
  // Not exposed in any profile of the `wa` server: it lives in its own `wa-perm` server.
  profiles: [],
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false },
};

/** How the integrator assembles the second MCP server and the runner flag. */
export const permissionServerDescriptor = {
  /** Key in `--mcp-config` (the same as `buildMcpConfig`). */
  serverName: PERMISSION_SERVER_NAME,
  toolName: PERMISSION_TOOL_NAME,
  /** Value of `--permission-prompt-tool`. */
  qualifiedToolName: PERMISSION_TOOL,
  tool: PERMISSION_TOOL_DEFINITION,
} as const;

/**
 * `approvals` module: `agentRequestPermission` route (blocking, only actor `assistant` with a run token).
 * `resolve` returns the service once the runtime is up.
 */
export function createApprovalsModule(
  resolve: () => ApprovalService | null,
  options: PermissionRequestOptions = {},
): AssistantModuleDescriptor {
  const route: ModuleRpcRoute = {
    schema: permissionToolInput,
    actors: ["assistant"],
    async call(input, ctx) {
      const service = resolve();
      if (!service) return { behavior: "deny", message: t("approvalsFlow.permissionTool.notAvailable") };
      return handlePermissionRequest(service, ctx.actor === "assistant" ? ctx.runId : null, input, {
        ...options,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
    },
  };
  return {
    name: "approvals",
    rpcRoutes: { agentRequestPermission: route },
    mcpTools: [PERMISSION_TOOL_DEFINITION],
    cliCommands: [],
  };
}
