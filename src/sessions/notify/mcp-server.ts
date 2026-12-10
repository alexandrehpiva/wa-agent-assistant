/**
 * `wa-notify` MCP server (`wa-mcp --notify`, spawned by Claude): a single tool,
 * `wa_agent_notify({kind, text})`, that only forwards to the daemon (`agentNotify` route, `session` actor,
 * delegation token). The token comes from the server's own `env` (`WA_NOTIFY_TOKEN`), set in the 0600
 * `--mcp-config`; never from the payload, argv or prompt. Any failure becomes a refusal with fixed text, without
 * echoing the input.
 */
import { chmod, writeFile } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { NOTIFY_KINDS, type NotifyKind } from "../../core/agent-ports.js";
import { EnvKey } from "../../core/env.js";
import { t } from "../../i18n/index.js";
import { MAX_ATTACHMENT_PATH_CHARS, MAX_NOTIFY_ATTACHMENTS } from "./attachments.js";
import { DEFAULT_NOTIFY_CONFIG, type NotifyDenialReason } from "./config.js";

export const NOTIFY_SERVER_NAME = "wa-notify";
export const NOTIFY_TOOL_NAME = "wa_agent_notify";
/** Value for `--allowedTools`. */
export const NOTIFY_QUALIFIED_TOOL = `mcp__${NOTIFY_SERVER_NAME}__${NOTIFY_TOOL_NAME}`;
export const NOTIFY_TOKEN_ENV = EnvKey.NotifyToken;
/** HTTP/RPC header carrying the token to the daemon. */
export const NOTIFY_TOKEN_HEADER = "x-wa-notify-token";
export const NOTIFY_RPC_METHOD = "agentNotify";

export type NotifyToolReply =
  | { accepted: true }
  | { accepted: false; reason: NotifyDenialReason | "unavailable"; detail?: string };

export interface NotifyServerOptions {
  version?: string;
  /** Calls the daemon with the environment's token. The token never passes through here as a model argument. */
  call: (input: {
    kind: NotifyKind;
    text: string;
    attachments?: string[];
  }) => Promise<{ accepted: boolean; reason?: string; detail?: string }>;
  progressEnabled?: boolean;
  maxChars?: number;
}

/** Hint for the model, per denial reason (the text is in the owner's language). */
const DENIAL_HINT_KEY = {
  token_unknown: "sessionsNotify.mcpServer.denialHint.tokenUnknown",
  token_expired: "sessionsNotify.mcpServer.denialHint.tokenExpired",
  token_exhausted: "sessionsNotify.mcpServer.denialHint.tokenExhausted",
  muted: "sessionsNotify.mcpServer.denialHint.muted",
  disabled: "sessionsNotify.mcpServer.denialHint.disabled",
  depth_exceeded: "sessionsNotify.mcpServer.denialHint.depthExceeded",
  text_too_long: "sessionsNotify.mcpServer.denialHint.textTooLong",
  empty_text: "sessionsNotify.mcpServer.denialHint.emptyText",
  rate_limited_session: "sessionsNotify.mcpServer.denialHint.rateLimitedSession",
  rate_limited_global: "sessionsNotify.mcpServer.denialHint.rateLimitedGlobal",
  rate_limited_progress: "sessionsNotify.mcpServer.denialHint.rateLimitedProgress",
  kind_disabled: "sessionsNotify.mcpServer.denialHint.kindDisabled",
  attachment_invalid: "sessionsNotify.mcpServer.denialHint.attachmentInvalid",
  invalid_kind: "sessionsNotify.mcpServer.denialHint.invalidKind",
  session_mismatch: "sessionsNotify.mcpServer.denialHint.rejected",
  unavailable: "sessionsNotify.mcpServer.denialHint.unavailable",
} as const;

function denialHint(reason: string): string {
  const key = DENIAL_HINT_KEY[reason as keyof typeof DENIAL_HINT_KEY];
  return key ? t(key) : t("sessionsNotify.mcpServer.denialHint.rejected");
}

function result(reply: NotifyToolReply): CallToolResult {
  if (reply.accepted) return { content: [{ type: "text", text: JSON.stringify({ accepted: true }) }] };
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify({
          accepted: false,
          reason: reply.reason,
          hint: denialHint(reply.reason),
          ...(reply.detail ? { detail: reply.detail } : {}),
        }),
      },
    ],
  };
}

export function notifyToolInputSchema(options: { progressEnabled?: boolean; maxChars?: number } = {}) {
  const kinds = NOTIFY_KINDS.filter((k) => k !== "progress" || options.progressEnabled === true);
  return z.strictObject({
    kind: z.enum(kinds as [NotifyKind, ...NotifyKind[]]),
    text: z
      .string()
      .min(1)
      .max(options.maxChars ?? DEFAULT_NOTIFY_CONFIG.maxChars),
    attachments: z
      .array(z.string().min(1).max(MAX_ATTACHMENT_PATH_CHARS))
      .max(MAX_NOTIFY_ATTACHMENTS)
      .optional()
      .describe(
        `Absolute paths of up to ${MAX_NOTIFY_ATTACHMENTS} files (photo, screenshot, pdf...) to send to the owner's own WhatsApp chat with the notice. The daemon copies them; regular files only, within the media size limit, never from ~/.ssh, ~/.wa-agent, ~/.agent-vault or keychains.`,
      ),
  });
}

export function createNotifyServer(options: NotifyServerOptions): McpServer {
  const server = new McpServer({ name: NOTIFY_SERVER_NAME, version: options.version ?? "0.1.0" });
  server.registerTool(
    NOTIFY_TOOL_NAME,
    {
      title: "Notify the assistant",
      description:
        'Wake the assistant of this run with a question for the user (kind="question") or with your final report (kind="final_report"). Self-contained, short text. Optional attachments: absolute paths of photos or files for the owner own chat. Never include secrets. Keep writing your normal answer in the chat history too.',
      inputSchema: notifyToolInputSchema(options),
      annotations: {
        title: "Notify the assistant",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input: {
      kind: NotifyKind;
      text: string;
      attachments?: string[] | undefined;
    }): Promise<CallToolResult> => {
      try {
        // A relative path is resolved from this process's directory (the same as the session's); the daemon only receives absolute paths.
        const attachments = input.attachments?.map((path) => resolvePath(path));
        const reply = await options.call({
          kind: input.kind,
          text: input.text,
          ...(attachments !== undefined && attachments.length > 0 ? { attachments } : {}),
        });
        if (reply.accepted) return result({ accepted: true });
        return result({
          accepted: false,
          reason: (reply.reason ?? "unavailable") as NotifyDenialReason,
          ...(reply.detail ? { detail: reply.detail } : {}),
        });
      } catch {
        return result({ accepted: false, reason: "unavailable" });
      }
    },
  );
  return server;
}

/** The server's environment token. Never printed. */
export function resolveNotifyToken(env: NodeJS.ProcessEnv): string {
  const token = env[NOTIFY_TOKEN_ENV];
  if (!token)
    throw new Error(`wa-mcp --notify needs the ${NOTIFY_TOKEN_ENV} environment variable (set by the daemon)`);
  return token;
}

// ---- `--mcp-config` assembly (the token travels only here) ------------------------------------

export interface NotifyServerSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** Server argv: never carries the token. */
export function buildNotifyServerArgs(): string[] {
  return ["--notify"];
}

/** `wa-notify` server entry in the `--mcp-config`: the token goes ONLY in `env`. */
export function buildNotifyServerSpec(input: {
  command: string;
  baseArgs?: readonly string[];
  token: string;
  /** Daemon home, if not the default. */
  home?: string;
}): NotifyServerSpec {
  return {
    command: input.command,
    args: [...(input.baseArgs ?? []), ...buildNotifyServerArgs()],
    env: { [NOTIFY_TOKEN_ENV]: input.token, ...(input.home ? { WA_AGENT_HOME: input.home } : {}) },
  };
}

/** Writes the `--mcp-config` with mode 0600 (the token stays out of `ps` and unreadable by other users). */
export async function writeNotifyMcpConfig(
  path: string,
  servers: { notify: NotifyServerSpec; others?: Record<string, unknown> },
): Promise<void> {
  const body = { mcpServers: { ...(servers.others ?? {}), [NOTIFY_SERVER_NAME]: servers.notify } };
  await writeFile(path, JSON.stringify(body), { mode: 0o600 });
  // `writeFile` applies the mode only on creation; this guarantees 0600 even if the file already existed.
  await chmod(path, 0o600);
}
