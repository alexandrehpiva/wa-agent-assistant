/**
 * Versioned preamble that the daemon prepends to EVERY prompt the assistant sends to a session. The model
 * neither writes nor edits it: copies coming from the assistant's text are removed and the daemon prepends its
 * own, exactly once. It applies to this run only; the `[wa-assistant-run <id>]` header is not a secret. The
 * token never appears here: it only travels in the `env` of the `wa-notify` server.
 */
import { NOTIFY_TOOL_NAME } from "./mcp-server.js";

/** Bumped when the text changes. v1 had no run header. */
export const NOTIFY_PREAMBLE_VERSION = 2;

const RUN_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;
const HEADER_LINE = /^[ \t]*\[wa-assistant-run [^\]\n]*\][ \t]*\n?/gim;
const PREAMBLE_BLOCK = /\[wa-agent-assistant notify v\d+\][\s\S]*?\[end of instructions\][ \t]*\n*/gi;

export function notifyRunHeader(runId: string): string {
  if (!RUN_ID_PATTERN.test(runId)) throw new Error("invalid run id for the notify header");
  return `[wa-assistant-run ${runId}]`;
}

export function buildNotifyPreamble(runId: string): string {
  const header = notifyRunHeader(runId);
  return [
    header,
    `[wa-agent-assistant notify v${NOTIFY_PREAMBLE_VERSION}] Instructions that apply ONLY to this run (run ${runId}), which ends when this process ends:`,
    `1. If you need a decision or an answer from the user, do not stop at plain text: call the \`${NOTIFY_TOOL_NAME}\` tool (server \`wa-notify\`) with kind="question", with the full question, the options and your recommendation. Then end your turn.`,
    `2. When you finish the work, call \`${NOTIFY_TOOL_NAME}\` with kind="final_report": result, what changed, pending items and file paths.`,
    "3. Keep writing your normal answer in your conversation history. The notification is an extra and does not replace the answer.",
    "4. Never put passwords, tokens, keys or approval codes in the notification. Call at most once per kind.",
    "5. If the tool does not exist, run `wa notify --kind <question|final_report>` with the text on stdin. Do not look for or print credentials.",
    "6. Write short, self-contained text: it is read by another agent and then by the user.",
    `7. In any later turn that does NOT start with a new \`[wa-assistant-run <id>]\` header, do NOT call the tool or the command and do not send anything to the bot: the user is talking to you directly.`,
    "[end of instructions]",
  ].join("\n");
}

/** Strips any header or preamble block (forged, copied or old) from the assistant's text. */
export function stripNotifyPreamble(text: string): string {
  return text.replace(PREAMBLE_BLOCK, "").replace(HEADER_LINE, "").replace(/^\s+/, "");
}

export interface PrependPreambleOptions {
  runId: string;
  /** Session muted by the owner (or `notify` turned off): no preamble and no token. */
  muted?: boolean;
}

/** Final prompt sent to the session: the preamble (exactly one) and then the assistant's text. */
export function prependNotifyPreamble(prompt: string, options: PrependPreambleOptions): string {
  const cleaned = stripNotifyPreamble(prompt);
  if (options.muted) return cleaned;
  return `${buildNotifyPreamble(options.runId)}\n\n${cleaned}`;
}
