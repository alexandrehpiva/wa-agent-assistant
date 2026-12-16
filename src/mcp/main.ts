#!/usr/bin/env node
/**
 * Entry point of the `wa-mcp` binary: stdio by default; `--http [--port N]` for Streamable HTTP on 127.0.0.1,
 * with a random Bearer token by default (`--no-token` turns it off, `WA_MCP_TOKEN` pins a value).
 * stdout is reserved for the protocol: logs go to stderr.
 */
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { DaemonClient, ensureDaemon } from "../client/daemon-client.js";
import { defaultManagedService } from "../client/service-managed.js";
import type { McpProfile } from "../core/agent-ports.js";
import { EnvKey, processEnv, readEnv } from "../core/env.js";
import { platformKind } from "../core/platform.js";
import type { ActorKind } from "../core/types.js";
import { loadAssistantConfig } from "../daemon/config.js";
import { HOME_ENV_VAR, resolveDaemonPaths } from "../daemon/paths.js";
import { ASSISTANT_MODULES } from "../modules.js";
import { VERSION } from "../service/version.js";
import { createNotifyServer, NOTIFY_RPC_METHOD, resolveNotifyToken } from "../sessions/notify/mcp-server.js";
import { DEFAULT_MCP_PORT, startHttpServer } from "./http.js";
import { prepareHttpAuth } from "./http-token.js";
import { createPermServer, permCallTimeoutMs, permTtlFromEnv } from "./perm-server.js";
import { createMcpServer } from "./server.js";

export interface McpArgs {
  http: boolean;
  /** `--no-token`: serve HTTP without authentication (explicit opt-out, with a warning). */
  noToken: boolean;
  port: number;
  home?: string;
  /** Tool profile (`--profile`). `assistant` identifies the MCP child of a run (requires `WA_RUN_TOKEN`). */
  profile: McpProfile;
  /** `--perm`: `wa-perm` server (only the `wa_agent_permission` tool; requires `WA_RUN_TOKEN`). */
  perm: boolean;
  /** `--notify`: `wa-notify` server (only `wa_agent_notify`; requires `WA_NOTIFY_TOKEN`, set by the daemon). */
  notify: boolean;
  help: boolean;
}

export const MCP_PROFILES: readonly McpProfile[] = ["full", "readonly", "assistant"];

/**
 * Daemon client identity according to the profile: `assistant` uses the run token from the environment
 * (`WA_RUN_TOKEN`; `WA_RUN_ID` is informational only); the other profiles are `mcp`. The token is never printed.
 */
export function resolveMcpIdentity(
  profile: McpProfile,
  env: NodeJS.ProcessEnv,
): { actor: ActorKind; runToken?: string } {
  if (profile !== "assistant") return { actor: "mcp" };
  const runToken = readEnv(EnvKey.RunToken, env);
  if (!runToken)
    throw new Error("--profile assistant needs the WA_RUN_TOKEN environment variable (set by the daemon)");
  return { actor: "assistant", runToken };
}

export const MCP_USAGE = `wa-mcp - MCP server for wa-agent-assistant (WhatsApp for AI agents)

Usage:
  wa-mcp                         serve over stdio (default; what MCP clients spawn)
  wa-mcp --http [--port N]       serve Streamable HTTP on 127.0.0.1:${DEFAULT_MCP_PORT} (path /mcp)
  wa-mcp --http --no-token       same, WITHOUT authentication (any local process can use it; prints a warning)
  wa-mcp --profile <name>        tool profile: full (default), readonly (read tools only), assistant (run child; needs WA_RUN_TOKEN)
  wa-mcp --perm                  serve only the permission tool of an assistant run (spawned by the daemon; needs WA_RUN_TOKEN)
  wa-mcp --notify                serve only the notify tool of a delegated session (spawned by the daemon; needs WA_NOTIFY_TOKEN)
  wa-mcp --home <dir>            use another state directory (default: $${HOME_ENV_VAR} or ~/.wa-agent)

Environment:
  WA_MCP_TOKEN                   with --http, use this bearer token instead of the generated one
                                 (by default a random token is saved in <state>/mcp-http.token, mode 0600)

Run \`wa mcp\` to print ready-to-paste client configuration.`;

function flagValue(argv: string[], index: number, flag: string): { value: string | undefined; next: number } {
  const arg = argv[index] ?? "";
  if (arg.startsWith(`${flag}=`)) return { value: arg.slice(flag.length + 1), next: index };
  return { value: argv[index + 1], next: index + 1 };
}

export function parseMcpArgs(argv: string[]): McpArgs {
  const args: McpArgs = {
    http: false,
    noToken: false,
    port: DEFAULT_MCP_PORT,
    profile: "full",
    perm: false,
    notify: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--http") args.http = true;
    else if (arg === "--no-token") args.noToken = true;
    else if (arg === "--perm") args.perm = true;
    else if (arg === "--notify") args.notify = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else if (arg === "--port" || arg.startsWith("--port=")) {
      const { value, next } = flagValue(argv, i, "--port");
      i = next;
      const port = Number(value);
      if (value === undefined || !Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error(`Invalid --port: ${value ?? "(missing)"}`);
      }
      args.port = port;
    } else if (arg === "--profile" || arg.startsWith("--profile=")) {
      const { value, next } = flagValue(argv, i, "--profile");
      i = next;
      const profile = MCP_PROFILES.find((p) => p === value);
      if (!profile)
        throw new Error(`Invalid --profile: ${value ?? "(missing)"} (use ${MCP_PROFILES.join(", ")})`);
      args.profile = profile;
    } else if (arg === "--home" || arg.startsWith("--home=")) {
      const { value, next } = flagValue(argv, i, "--home");
      i = next;
      if (!value) throw new Error("--home needs a directory");
      args.home = value;
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  if (args.noToken && !args.http) throw new Error("--no-token only applies together with --http");
  if (args.perm && (args.http || args.profile !== "full"))
    throw new Error("--perm is a stdio server of its own: it does not combine with --http or --profile");
  if (args.notify && (args.perm || args.http || args.profile !== "full"))
    throw new Error(
      "--notify is a stdio server of its own: it does not combine with --perm, --http or --profile",
    );
  return args;
}

async function main(argv: string[]): Promise<void> {
  let args: McpArgs;
  try {
    args = parseMcpArgs(argv);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${MCP_USAGE}\n`);
    process.exitCode = 2;
    return;
  }
  if (args.help) {
    process.stdout.write(`${MCP_USAGE}\n`);
    return;
  }

  if (args.notify) {
    let token: string;
    try {
      token = resolveNotifyToken(processEnv());
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 2;
      return;
    }
    // The token lives only in this process (the child's environment) and in the daemon call header.
    const notifyClient = new DaemonClient({ homeDir: args.home, actor: "session", notifyToken: token });
    serveStdio(() =>
      createNotifyServer({
        version: VERSION,
        call: (input) => notifyClient.callModule(NOTIFY_RPC_METHOD, input),
      }),
    );
    return;
  }

  let identity: ReturnType<typeof resolveMcpIdentity>;
  try {
    // `wa-perm` talks to the daemon as the run (actor `assistant`), same as the `assistant` profile.
    identity = resolveMcpIdentity(args.perm ? "assistant" : args.profile, processEnv());
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
    return;
  }
  const client = new DaemonClient({ homeDir: args.home, ...identity });
  if (args.perm) {
    // The permission call waits for the owner: request deadline + margin, not the client's default 30 s.
    const permTimeoutMs = permCallTimeoutMs(permTtlFromEnv(processEnv()));
    serveStdio(() =>
      createPermServer({
        version: VERSION,
        callModule: (method, input) => client.callModule(method, input, permTimeoutMs),
      }),
    );
    return;
  }
  const factory = () =>
    createMcpServer(client, {
      version: VERSION,
      profile: args.profile,
      modules: ASSISTANT_MODULES,
      // The owner's time zone comes from the config on every call (`assistant.timezone`; absent = the computer's).
      timeZone: async () => (await loadAssistantConfig(resolveDaemonPaths({ homeDir: args.home }))).timezone,
      callModule: (method, input, timeoutMs) =>
        timeoutMs === undefined
          ? client.callModule(method, input)
          : client.callModule(method, input, timeoutMs),
      // Single auto-start: if the daemon goes down, the first call fails, we try to start it and repeat the call.
      recoverDaemon: () =>
        ensureDaemon({
          homeDir: args.home,
          spawn: true,
          // With launchd in the picture the MCP server only waits; it never creates a second daemon.
          ...(args.home === undefined && !readEnv(EnvKey.AgentHome)
            ? {
                launchd: (() => {
                  const service = defaultManagedService(platformKind(), false);
                  return { manager: service.manager, state: service.state, start: service.start };
                })(),
              }
            : {}),
        }),
    });

  if (!args.http) {
    serveStdio(factory);
    return;
  }

  const auth = prepareHttpAuth({
    stateDir: resolveDaemonPaths({ homeDir: args.home }).stateDir,
    env: processEnv(),
    noToken: args.noToken,
    stderrIsTty: process.stderr.isTTY === true,
  });
  const server = await startHttpServer(factory, { port: args.port, token: auth.token });
  process.stderr.write(`wa-mcp listening on ${server.url}\n${auth.announce.join("\n")}\n`);
  const shutdown = () => void server.close().finally(() => process.exit(0));
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(realpathSync(entry)).href) {
  await main(process.argv.slice(2));
}
