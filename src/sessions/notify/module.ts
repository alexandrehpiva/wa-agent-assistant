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
import { t } from "../../i18n/index.js";
import { MAX_ATTACHMENT_PATH_CHARS, MAX_NOTIFY_ATTACHMENTS } from "./attachments.js";
import { NOTIFY_CLI_EXIT, runNotifyCli } from "./cli.js";
import { isValidNotifySource, NOTIFY_SOURCE_KIND } from "./external-source.js";
import { NOTIFY_RPC_METHOD } from "./mcp-server.js";
import { SECRET_LINK_KIND, type SecretLinkReply } from "./secret-link.js";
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

/** Temporary secret link from an ordinary owner session: same channel as `agentNotifyLocal` (CLI actor, `--session`). */
export interface SecretLinkBinding {
  send(input: { session: string; text: string; ttlSec?: number | undefined }): Promise<SecretLinkReply>;
}
let boundSecretLink: SecretLinkBinding | null = null;

export function bindSecretLinkNotify(binding: SecretLinkBinding | null): void {
  boundSecretLink = binding;
}

const secretLinkInput = z.strictObject({
  session: z.string().min(1).max(200),
  text: z.string().min(1).max(5_000),
  ttlSec: z.number().int().min(1).max(86_400).optional(),
});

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

/** "Nothing was sent" line for a refused notice: the reason, and the detail when the daemon gave one. */
function refusedText(reply: Extract<NotifyReply, { accepted: false }>): string {
  return reply.detail
    ? t("sessionsNotify.module.nothingSentWithDetail", { reason: reply.reason, detail: reply.detail })
    : t("sessionsNotify.module.nothingSent", { reason: reply.reason });
}

/** Short reason for a source notice that could not be delivered, without echoing any notice content. */
function sourceFailureReason(error: unknown): string {
  if (error instanceof WaError) {
    if (error.code === "NOT_CONNECTED" || error.code === "LOGGED_OUT") {
      return t("sessionsNotify.module.whatsappNotConnected");
    }
    if (error.details?.reason === "unavailable") return t("sessionsNotify.module.notificationsUnavailable");
    if (error.details?.reason === "daemon_unreachable") return t("sessionsNotify.module.daemonUnreachable");
    return error.message;
  }
  const code = (error as { code?: unknown } | null)?.code;
  const name = (error as { name?: unknown } | null)?.name;
  if (typeof code === "string" || name === "DaemonUnavailableError") {
    return t("sessionsNotify.module.daemonUnreachable");
  }
  return error instanceof Error ? error.message : t("sessionsNotify.module.unexpectedError");
}

/** `wa notify --kind secret_link --session <id> [--ttl <s>] --text -`: text on stdin, never as an argument. */
async function runSecretLink(
  ctx: CliContext,
  opts: Record<string, unknown>,
  attachmentCount: number,
): Promise<void> {
  if (opts.session === undefined || opts.source !== undefined) {
    throw new UsageError(t("sessionsNotify.secretLink.usage"));
  }
  if (attachmentCount > 0) throw new UsageError(t("sessionsNotify.secretLink.attachNotAllowed"));
  if (opts.text !== undefined && opts.text !== "-") {
    throw new UsageError(t("sessionsNotify.module.textFromStdinOnly"));
  }
  let ttlSec: number | undefined;
  if (opts.ttl !== undefined) {
    if (!/^\d{1,6}$/.test(String(opts.ttl)))
      throw new UsageError(t("sessionsNotify.secretLink.ttlNotNumber"));
    ttlSec = Number(opts.ttl);
  }
  const text = (await ctx.deps.io.readStdin()).trim();
  if (text === "") throw new UsageError(t("sessionsNotify.module.emptyText"));
  const api = (await ctx.api()) as unknown as { callModule?: <T>(m: string, i: unknown) => Promise<T> };
  if (typeof api.callModule !== "function") {
    throw new WaError("UNSUPPORTED", t("cliCore.doctorAccept.cannotReachModules"));
  }
  const reply = await api.callModule<SecretLinkReply>("agentNotifySecretLink", {
    session: String(opts.session),
    text,
    ...(ttlSec !== undefined ? { ttlSec } : {}),
  });
  if (!reply.accepted) {
    throw new CommandFailure(
      reply.detail
        ? t("sessionsNotify.module.nothingSentWithDetail", { reason: reply.reason, detail: reply.detail })
        : t("sessionsNotify.module.nothingSent", { reason: reply.reason }),
    );
  }
  ctx.print(
    reply.dryRun
      ? t("sessionsNotify.secretLink.dryRun")
      : reply.redactions > 0
        ? t("sessionsNotify.secretLink.sentRedacted", { ttl: reply.ttlSec, count: reply.redactions })
        : t("sessionsNotify.secretLink.sentOk", { ttl: reply.ttlSec }),
  );
}

function registerNotifyCli(program: Command, ctx: CliContext): void {
  ctx.action(
    program
      .command("notify")
      .description(t("sessionsNotify.module.commandDescription"))
      .option("--kind <kind>", t("sessionsNotify.module.kindOption"))
      .option("--ttl <seconds>", t("sessionsNotify.module.ttlOption"))
      .option("--session <id>", t("sessionsNotify.module.sessionOption"))
      .option("--source <label>", t("sessionsNotify.module.sourceOption"))
      .option("--text <text>", t("sessionsNotify.module.textOption"))
      .option(
        "--attach <file>",
        t("sessionsNotify.module.attachOption", { max: MAX_NOTIFY_ATTACHMENTS }),
        (value: string, previous: string[] = []) => [...previous, value],
      )
      .allowUnknownOption(false),
    async (call) => {
      // Relative paths are resolved from the caller's directory; the daemon only receives absolute paths.
      const attachments = ((call.opts.attach as string[] | undefined) ?? []).map((path) => resolvePath(path));
      if (attachments.length > MAX_NOTIFY_ATTACHMENTS) {
        throw new UsageError(t("sessionsNotify.module.tooManyAttach", { max: MAX_NOTIFY_ATTACHMENTS }));
      }
      if (call.opts.ttl !== undefined && String(call.opts.kind ?? "") !== SECRET_LINK_KIND) {
        throw new UsageError(t("sessionsNotify.secretLink.ttlOnlyForSecretLink"));
      }
      if (String(call.opts.kind ?? "") === SECRET_LINK_KIND) {
        await runSecretLink(ctx, call.opts, attachments.length);
        return;
      }
      if (call.opts.source !== undefined) {
        if (call.opts.session !== undefined) {
          throw new UsageError(t("sessionsNotify.module.sourceAndSession"));
        }
        const source = String(call.opts.source);
        if (!isValidNotifySource(source)) {
          throw new UsageError(t("sessionsNotify.module.invalidSourceLabel"));
        }
        if (String(call.opts.kind ?? "") !== NOTIFY_SOURCE_KIND) {
          throw new UsageError(t("sessionsNotify.module.sourceUsage", { kind: NOTIFY_SOURCE_KIND }));
        }
        if (call.opts.text !== undefined && call.opts.text !== "-") {
          throw new UsageError(t("sessionsNotify.module.textFromStdinOnly"));
        }
        const text = (await ctx.deps.io.readStdin()).trim();
        if (text === "") throw new UsageError(t("sessionsNotify.module.emptyText"));
        // From here on every failure is "not sent" (exit 1) with the reason on stderr, so a tool that calls this
        // as a best-effort notification can tell a refusal from its own mistakes.
        let reply: NotifyReply;
        try {
          const api = (await ctx.api()) as unknown as {
            callModule?: <T>(m: string, i: unknown) => Promise<T>;
          };
          if (typeof api.callModule !== "function") {
            throw new WaError("UNSUPPORTED", t("cliCore.doctorAccept.cannotReachModules"));
          }
          reply = await api.callModule<NotifyReply>("agentNotifyLocal", {
            kind: NOTIFY_SOURCE_KIND,
            text,
            source,
            ...(attachments.length > 0 ? { attachments } : {}),
          });
        } catch (error) {
          throw new CommandFailure(
            t("sessionsNotify.module.nothingSent", { reason: sourceFailureReason(error) }),
          );
        }
        if (!reply.accepted) {
          throw new CommandFailure(refusedText(reply));
        }
        ctx.print("ok");
        return;
      }
      if (call.opts.session !== undefined) {
        const kind = String(call.opts.kind ?? "");
        if (!(LOCAL_KINDS as readonly string[]).includes(kind)) {
          throw new UsageError(t("sessionsNotify.module.sessionUsage"));
        }
        if (call.opts.text !== undefined && call.opts.text !== "-") {
          throw new UsageError(t("sessionsNotify.module.textFromStdinOnly"));
        }
        const text = (await ctx.deps.io.readStdin()).trim();
        if (text === "") throw new UsageError(t("sessionsNotify.module.emptyText"));
        const api = (await ctx.api()) as unknown as { callModule?: <T>(m: string, i: unknown) => Promise<T> };
        if (typeof api.callModule !== "function") {
          throw new WaError("UNSUPPORTED", t("cliCore.doctorAccept.cannotReachModules"));
        }
        const reply = await api.callModule<NotifyReply>("agentNotifyLocal", {
          kind,
          text,
          session: String(call.opts.session),
          ...(attachments.length > 0 ? { attachments } : {}),
        });
        if (!reply.accepted) {
          throw new CommandFailure(refusedText(reply));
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
      if (code === NOTIFY_CLI_EXIT.usage)
        throw new UsageError(err.trim() || t("sessionsNotify.module.invalidUsage"));
      if (code !== NOTIFY_CLI_EXIT.ok) {
        throw new CommandFailure(err.trim() || t("sessionsNotify.module.nothingSentPlain"));
      }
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
    // Temporary secret link (unredacted, deleted after the ttl). Same channel and actor as `agentNotifyLocal`: only the
    // `cli` actor, never MCP or the assistant, and the session must be one the daemon knows.
    agentNotifySecretLink: {
      schema: secretLinkInput,
      actors: ["cli"],
      call: async (input) => {
        if (!boundSecretLink) {
          throw new WaError("UNSUPPORTED", "notifications are not available", { reason: "unavailable" });
        }
        return boundSecretLink.send(secretLinkInput.parse(input));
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
