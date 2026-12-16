/**
 * `wa-perm` MCP server (`wa-mcp --perm`): a single tool, `wa_agent_permission`, which Claude Code calls
 * through `--permission-prompt-tool`. It only forwards the request to the daemon (route `agentRequestPermission`,
 * actor `assistant` with the run token) and returns the decision in the format Claude reads. Any failure becomes
 * `deny`, with its own text per failure class (`perm-failures.ts`) and one stderr log line (class only).
 *
 * The `runId` never comes from the payload: the daemon derives it from the token. The `tool_use` id from the MCP
 * call's `_meta` (`claudecode/toolUseId`) is sent along so the daemon can cross-check it against the payload's
 * (anti-fabrication).
 */
import type { CallToolResult } from "@modelcontextprotocol/server";
import { McpServer } from "@modelcontextprotocol/server";
import { PERM_FAILURE, PERM_FAILURE_TEXT, type PermFailureClass } from "../agent/approvals/perm-failures.js";
import {
  PERMISSION_TOOL_DEFINITION,
  type PermissionResponse,
  toMcpResult,
} from "../agent/approvals/permission-tool.js";
import { EnvKey } from "../core/env.js";
import { WaError } from "../core/types.js";
import { VERSION } from "../service/version.js";

export interface PermServerOptions {
  version?: string;
  /** Calls a module route on the daemon (`DaemonClient.callModule`). */
  callModule: (method: string, input: unknown) => Promise<unknown>;
  /** One diagnostic line per failure (class only; never content). Default: JSON on stderr. */
  log?: (line: Record<string, unknown>) => void;
}

/** Margin above the request deadline so the daemon's answer (the denial on expiry) can reach the client. */
export const PERM_TIMEOUT_MARGIN_MS = 60_000;
/**
 * Wait when the daemon does not say the request deadline (60 min). It is above any value the Settings screen accepts
 * for `assistant.approvals.ttlSec`, so the client never gives up before the owner can answer; the daemon always sends the real deadline.
 */
export const DEFAULT_PERM_TTL_MS = 3_600_000;
/** Environment variable with the request deadline in ms, set by the daemon on the `wa-perm` child. */
export const PERM_TTL_ENV = EnvKey.PermTtlMs;

/**
 * `wa-perm` client timeout >= request deadline + margin. It derives from the same deadline `ApprovalService`
 * uses, never from a second constant: the client must not give up before the owner can answer.
 */
export function permCallTimeoutMs(ttlMs: number): number {
  return Math.max(0, Math.floor(ttlMs)) + PERM_TIMEOUT_MARGIN_MS;
}

/** Reads the deadline from the environment; missing or invalid falls back to the default (which covers the daemon's default). */
export function permTtlFromEnv(env: NodeJS.ProcessEnv): number {
  const value = Number(env[PERM_TTL_ENV]);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_PERM_TTL_MS;
}

/** Failure class of a daemon call, from the error's structured details (never from its text). */
export function classifyPermFailure(error: unknown): PermFailureClass {
  if (!(error instanceof WaError)) return PERM_FAILURE.other;
  const reason = error.details?.reason;
  if (reason === "daemon_unreachable") return PERM_FAILURE.daemonUnreachable;
  if (reason === "daemon_timeout") return PERM_FAILURE.waitTimeout;
  if (reason === "invalid_run_token") return PERM_FAILURE.tokenRevoked;
  if (error.code === "INVALID_INPUT") return PERM_FAILURE.payloadInvalid;
  return PERM_FAILURE.other;
}

function stderrLog(line: Record<string, unknown>): void {
  try {
    process.stderr.write(`${JSON.stringify(line)}\n`);
  } catch {
    // stderr closed: nothing to do.
  }
}

/** `tool_use` id that Claude Code puts in the MCP call's `_meta`. */
export function toolUseIdFromContext(ctx: unknown): string | undefined {
  const meta = (ctx as { mcpReq?: { _meta?: Record<string, unknown> } } | undefined)?.mcpReq?._meta;
  const id = meta?.["claudecode/toolUseId"];
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

export function createPermServer(opts: PermServerOptions): McpServer {
  const server = new McpServer({ name: "wa-perm", version: opts.version ?? VERSION });
  server.registerTool(
    PERMISSION_TOOL_DEFINITION.name,
    {
      title: PERMISSION_TOOL_DEFINITION.title,
      description: PERMISSION_TOOL_DEFINITION.description,
      inputSchema: PERMISSION_TOOL_DEFINITION.inputSchema,
      annotations: {
        title: PERMISSION_TOOL_DEFINITION.title,
        ...PERMISSION_TOOL_DEFINITION.annotations,
        openWorldHint: false,
      },
    },
    async (input: unknown, ctx: unknown): Promise<CallToolResult> => {
      const metaId = toolUseIdFromContext(ctx);
      const payload =
        typeof input === "object" && input !== null
          ? { ...(input as Record<string, unknown>), ...(metaId ? { meta_tool_use_id: metaId } : {}) }
          : input;
      try {
        const response = (await opts.callModule(
          PERMISSION_TOOL_DEFINITION.rpcMethod,
          payload,
        )) as PermissionResponse;
        return toMcpResult(response);
      } catch (error) {
        const failure = classifyPermFailure(error);
        try {
          (opts.log ?? stderrLog)({ event: "perm_failure", class: failure });
        } catch {
          // The diagnostic never changes the response.
        }
        return toMcpResult({ behavior: "deny", message: PERM_FAILURE_TEXT[failure] });
      }
    },
  );
  return server;
}
