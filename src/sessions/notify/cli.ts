/**
 * Surface of the `wa notify --kind <question|final_report>` command: thin, the text comes from stdin and the
 * token ONLY from the environment (`WA_NOTIFY_TOKEN`); a token argument is never accepted (it would show up in
 * `ps`). Calls the same `agentNotify` route as the MCP tool. Registration in `program.ts` is done elsewhere:
 * only the logic lives here.
 */
import { NOTIFY_KINDS } from "../../core/agent-ports.js";
import { MAX_NOTIFY_ATTACHMENTS } from "./attachments.js";
import { NOTIFY_TOKEN_ENV } from "./mcp-server.js";

export const NOTIFY_CLI_EXIT = { ok: 0, denied: 1, usage: 2 } as const;

export interface NotifyCliDeps {
  argv: readonly string[];
  env: NodeJS.ProcessEnv;
  readStdin: () => Promise<string>;
  /** Calls the `agentNotify` route with the token. Throws if the daemon is unreachable. */
  call: (
    token: string,
    input: { kind: string; text: string; attachments?: string[] },
  ) => Promise<{ accepted: boolean; reason?: string; detail?: string }>;
  out: (line: string) => void;
  err: (line: string) => void;
}

function kindFlag(argv: readonly string[]): string | null | "bad" {
  // The token never comes as an argument: any `--token` is refused before looking at the rest.
  if (argv.some((arg) => arg === "--token" || arg.startsWith("--token="))) return "bad";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg === "--kind") return argv[i + 1] ?? null;
    if (arg.startsWith("--kind=")) return arg.slice("--kind=".length);
  }
  return null;
}

/** Values of `--attach <file>` (repeatable, also `--attach=<file>`). */
export function attachFlags(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg === "--attach") {
      const next = argv[i + 1];
      if (next !== undefined) out.push(next);
      i += 1;
    } else if (arg.startsWith("--attach=")) {
      out.push(arg.slice("--attach=".length));
    }
  }
  return out;
}

export async function runNotifyCli(deps: NotifyCliDeps): Promise<number> {
  const kind = kindFlag(deps.argv);
  if (kind === "bad") {
    deps.err(`The token is read only from ${NOTIFY_TOKEN_ENV}; it is never accepted as an argument.`);
    return NOTIFY_CLI_EXIT.usage;
  }
  const allowed = NOTIFY_KINDS.filter((k) => k !== "progress");
  if (kind === null || !(allowed as readonly string[]).includes(kind)) {
    deps.err(`Usage: wa notify --kind <${allowed.join("|")}> [--attach <file>]... (text on stdin)`);
    return NOTIFY_CLI_EXIT.usage;
  }
  const attachments = attachFlags(deps.argv);
  if (attachments.some((path) => path === "")) {
    deps.err("Empty --attach value; nothing was sent.");
    return NOTIFY_CLI_EXIT.usage;
  }
  if (attachments.length > MAX_NOTIFY_ATTACHMENTS) {
    deps.err(`At most ${MAX_NOTIFY_ATTACHMENTS} --attach files per notification; nothing was sent.`);
    return NOTIFY_CLI_EXIT.usage;
  }
  const token = deps.env[NOTIFY_TOKEN_ENV];
  if (!token) {
    // Without a token this is not a delegated run; an ordinary session uses `--session` (the inbox note carries the
    // exact command). The message says so instead of sounding like a missing Claude Code permission.
    deps.err(
      "Nothing was sent: this is not a delegated run (no WA_NOTIFY_TOKEN). From an ordinary session run `wa notify --kind <question|final_report> --session <this session id> --text -` with the text on stdin.",
    );
    return NOTIFY_CLI_EXIT.denied;
  }
  const text = (await deps.readStdin()).trim();
  if (text === "") {
    deps.err("Empty text; nothing was sent.");
    return NOTIFY_CLI_EXIT.usage;
  }
  try {
    const reply = await deps.call(token, {
      kind,
      text,
      ...(attachments.length > 0 ? { attachments } : {}),
    });
    if (reply.accepted) {
      deps.out("ok");
      return NOTIFY_CLI_EXIT.ok;
    }
    deps.err(`denied: ${reply.reason ?? "unknown"}${reply.detail ? ` (${reply.detail})` : ""}`);
    return NOTIFY_CLI_EXIT.denied;
  } catch {
    deps.err("The assistant daemon could not be reached; nothing was sent.");
    return NOTIFY_CLI_EXIT.denied;
  }
}
