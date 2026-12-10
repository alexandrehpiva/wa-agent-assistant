/**
 * Versioned preamble that the daemon prepends to EVERY prompt the assistant sends to a session. The model
 * neither writes nor edits it: copies coming from the assistant's text are removed and the daemon prepends its
 * own, exactly once. It applies to this run only; the `[wa-assistant-run <id>]` header is not a secret. The
 * token never appears here: it only travels in the `env` of the `wa-notify` server.
 */
import { t } from "../../i18n/index.js";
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

/**
 * The instruction block the model reads. The `[wa-agent-assistant notify v<n>]` and `[end of instructions]` markers
 * are protocol: `PREAMBLE_BLOCK` strips the block by them, so they stay in English in every language.
 */
export function buildNotifyPreamble(runId: string): string {
  const header = notifyRunHeader(runId);
  return [
    header,
    t("sessionsNotify.preamble.intro", { version: NOTIFY_PREAMBLE_VERSION, runId }),
    t("sessionsNotify.preamble.askUser", { tool: NOTIFY_TOOL_NAME }),
    t("sessionsNotify.preamble.finalReport", { tool: NOTIFY_TOOL_NAME }),
    t("sessionsNotify.preamble.keepAnswer"),
    t("sessionsNotify.preamble.noSecrets"),
    t("sessionsNotify.preamble.noToolFallback"),
    t("sessionsNotify.preamble.shortText"),
    t("sessionsNotify.preamble.laterTurns"),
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
