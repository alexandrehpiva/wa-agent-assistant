/**
 * Session notification descriptor: the `agentNotify` route (actor `session`, delegation token in the header) and the
 * `wa notify --kind <question|final_report>` command (text on stdin, token only from the environment). The service
 * is bound by the runtime (`bindNotify`); when unbound the route refuses with `unavailable`, never accepting silently.
 */

import { resolve as resolvePath } from "node:path";
import type { Command } from "commander";
import { z } from "zod";
import { type CliContext, CommandFailure, UsageError } from "../../cli/context.js";
import { DaemonClient } from "../../client/daemon-client.js";
import type { AssistantModuleDescriptor } from "../../core/agent-ports.js";
import { processEnv } from "../../core/env.js";
import { WaError } from "../../core/types.js";
import { MAX_ATTACHMENT_PATH_CHARS, MAX_NOTIFY_ATTACHMENTS } from "./attachments.js";
import { NOTIFY_CLI_EXIT, runNotifyCli } from "./cli.js";
import { isValidNotifySource, NOTIFY_SOURCE_KIND } from "./external-source.js";
import { NOTIFY_RPC_METHOD } from "./mcp-server.js";
import { type NotifyReply, type NotifyServiceHandle, notifyCallInput } from "./service.js";

let bound: NotifyServiceHandle | null = null;

/** Notification from an ordinary owner session (no delegation token): the daemon resolves the session and issues a single-use token. */
export interface LocalNotifyBinding {
  /** Exactly one of `session` (an ordinary Claude Code session) or `source` (a local external tool) is set. */
  notify(input: {
    kind: string;
    text: string;
    session?: string | undefined;
    source?: string | undefined;
    attachments?: string[] | undefined;
  }): Promise<NotifyReply>;
}
let boundLocal: LocalNotifyBinding | null = null;

export function bindLocalNotify(binding: LocalNotifyBinding | null): void {
  boundLocal = binding;
}

const LOCAL_KINDS = ["question", "final_report"] as const;
const localNotifyInput = z
  .strictObject({
    kind: z.enum(LOCAL_KINDS),
    text: z.string().min(1).max(100_000),
    session: z.string().min(1).max(200).optional(),
    source: z.string().min(1).max(200).optional(),
    attachments: z
      .array(z.string().min(1).max(MAX_ATTACHMENT_PATH_CHARS))
      .max(MAX_NOTIFY_ATTACHMENTS)
      .optional(),
  })
  .refine((input) => (input.session === undefined) !== (input.source === undefined), {
    message: "exactly one of session or source is required",
  })
  .refine((input) => input.source === undefined || isValidNotifySource(input.source), {
    message: "invalid source label",
  })
  .refine((input) => input.source === undefined || input.kind === NOTIFY_SOURCE_KIND, {
    message: `a source can only send ${NOTIFY_SOURCE_KIND}`,
  });

export function bindNotify(service: NotifyServiceHandle | null): void {
  bound = service;
}

/** Short reason for a source notice that could not be delivered, without echoing any notice content. */
function sourceFailureReason(error: unknown): string {
  if (error instanceof WaError) {
    if (error.code === "NOT_CONNECTED" || error.code === "LOGGED_OUT") return "WhatsApp is not connected";
    if (error.details?.reason === "unavailable") return "notifications are not available";
    if (error.details?.reason === "daemon_unreachable") return "the assistant daemon could not be reached";
    return error.message;
  }
  const code = (error as { code?: unknown } | null)?.code;
  const name = (error as { name?: unknown } | null)?.name;
  if (typeof code === "string" || name === "DaemonUnavailableError") {
    return "the assistant daemon could not be reached";
  }
  return error instanceof Error ? error.message : "unexpected error";
}

function registerNotifyCli(program: Command, ctx: CliContext): void {
  ctx.action(
    program
      .command("notify")
      .description(
        "From a delegated session: send the assistant a question or the final report (text on stdin)",
      )
      .option("--kind <kind>", "question or final_report")
      .option("--session <id>", "an ordinary session of yours (no delegation token): its id")
      .option(
        "--source <label>",
        "a local external tool (not a Claude Code session), final_report only; mutually exclusive with --session. Pattern ^[a-z0-9][a-z0-9._-]{0,39}$",
      )
      .option("--text <text>", 'use "-" (the default) to read the text from stdin')
      .option(
        "--attach <file>",
        `a photo, screenshot or file to send to the owner's own chat with the notice (repeatable, up to ${MAX_NOTIFY_ATTACHMENTS})`,
        (value: string, previous: string[] = []) => [...previous, value],
      )
      .allowUnknownOption(false),
    async (call) => {
      // Relative paths are resolved from the caller's directory; the daemon only receives absolute paths.
      const attachments = ((call.opts.attach as string[] | undefined) ?? []).map((path) => resolvePath(path));
      if (attachments.length > MAX_NOTIFY_ATTACHMENTS) {
        throw new UsageError(`At most ${MAX_NOTIFY_ATTACHMENTS} --attach files per notification.`);
      }
      if (call.opts.source !== undefined) {
        if (call.opts.session !== undefined) {
          throw new UsageError("--source and --session are mutually exclusive.");
        }
        const source = String(call.opts.source);
        if (!isValidNotifySource(source)) {
          throw new UsageError(
            "Invalid --source label: use ^[a-z0-9][a-z0-9._-]{0,39}$ (lowercase, up to 40).",
          );
        }
        if (String(call.opts.kind ?? "") !== NOTIFY_SOURCE_KIND) {
          throw new UsageError(
            `Usage: wa notify --kind ${NOTIFY_SOURCE_KIND} --source <label> --text - (a source can only send ${NOTIFY_SOURCE_KIND}).`,
          );
        }
        if (call.opts.text !== undefined && call.opts.text !== "-") {
          throw new UsageError('The text is read from stdin only: pass "--text -".');
        }
        const text = (await ctx.deps.io.readStdin()).trim();
        if (text === "") throw new UsageError("Empty text; nothing was sent.");
        // From here on every failure is "not sent" (exit 1) with the reason on stderr, so a tool that calls this
        // as a best-effort notification can tell a refusal from its own mistakes.
        let reply: NotifyReply;
        try {
          const api = (await ctx.api()) as unknown as {
            callModule?: <T>(m: string, i: unknown) => Promise<T>;
          };
          if (typeof api.callModule !== "function") {
            throw new WaError("UNSUPPORTED", "This client cannot reach the assistant modules.");
          }
          reply = await api.callModule<NotifyReply>("agentNotifyLocal", {
            kind: NOTIFY_SOURCE_KIND,
            text,
            source,
            ...(attachments.length > 0 ? { attachments } : {}),
          });
        } catch (error) {
          throw new CommandFailure(`Nothing was sent (${sourceFailureReason(error)}).`);
        }
        if (!reply.accepted) {
          throw new CommandFailure(
            `Nothing was sent (${reply.reason}${reply.detail ? `: ${reply.detail}` : ""}).`,
          );
        }
        ctx.print("ok");
        return;
      }
      if (call.opts.session !== undefined) {
        const kind = String(call.opts.kind ?? "");
        if (!(LOCAL_KINDS as readonly string[]).includes(kind)) {
          throw new UsageError("Usage: wa notify --kind <question|final_report> --session <id> --text -");
        }
        if (call.opts.text !== undefined && call.opts.text !== "-") {
          throw new UsageError('The text is read from stdin only: pass "--text -".');
        }
        const text = (await ctx.deps.io.readStdin()).trim();
        if (text === "") throw new UsageError("Empty text; nothing was sent.");
        const api = (await ctx.api()) as unknown as { callModule?: <T>(m: string, i: unknown) => Promise<T> };
        if (typeof api.callModule !== "function") {
          throw new WaError("UNSUPPORTED", "This client cannot reach the assistant modules.");
        }
        const reply = await api.callModule<NotifyReply>("agentNotifyLocal", {
          kind,
          text,
          session: String(call.opts.session),
          ...(attachments.length > 0 ? { attachments } : {}),
        });
        if (!reply.accepted) {
          throw new CommandFailure(
            `Nothing was sent (${reply.reason}${reply.detail ? `: ${reply.detail}` : ""}).`,
          );
        }
        ctx.print("ok");
        return;
      }
      const argv = [
        ...(call.opts.kind === undefined ? [] : ["--kind", String(call.opts.kind)]),
        ...attachments.flatMap((path) => ["--attach", path]),
      ];
      let out = "";
      let err = "";
      const code = await runNotifyCli({
        argv,
        env: processEnv(),
        readStdin: () => ctx.deps.io.readStdin(),
        call: async (token, input) =>
          new DaemonClient({ actor: "session", notifyToken: token }).callModule<NotifyReply>(
            NOTIFY_RPC_METHOD,
            input,
          ),
        out: (line) => {
          out += `${line}\n`;
        },
        err: (line) => {
          err += `${line}\n`;
        },
      });
      if (out) ctx.print(out.trimEnd());
      if (code === NOTIFY_CLI_EXIT.usage) throw new UsageError(err.trim() || "Invalid usage.");
      if (code !== NOTIFY_CLI_EXIT.ok) throw new CommandFailure(err.trim() || "Nothing was sent.");
    },
  );
}

export const notifyModule: AssistantModuleDescriptor = {
  name: "notify",
  rpcRoutes: {
    // Ordinary owner session (CLI on the machine, no token): only the `cli` actor, never MCP or the assistant. The
    // text stays untrusted and goes through the same service limits (6 per hour per session, size, redaction).
    agentNotifyLocal: {
      schema: localNotifyInput,
      actors: ["cli"],
      call: async (input) => {
        if (!boundLocal) {
          throw new WaError("UNSUPPORTED", "notifications are not available", { reason: "unavailable" });
        }
        return boundLocal.notify(localNotifyInput.parse(input));
      },
    },
    [NOTIFY_RPC_METHOD]: {
      schema: notifyCallInput,
      actors: ["session"],
      call: async (input, ctx) => {
        if (!bound || !ctx.notifyToken) {
          throw new WaError("UNSUPPORTED", "notifications are not available", { reason: "unavailable" });
        }
        return bound.handleRaw(ctx.notifyToken, input, "tool");
      },
    },
  },
  mcpTools: [],
  cliCommands: [registerNotifyCli],
};
