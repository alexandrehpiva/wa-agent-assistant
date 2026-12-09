/**
 * Tool-call markup written as TEXT in the model's final answer.
 *
 * When the `claude` process runs without the `wa` MCP server (the connection timed out at 30 s on a loaded machine),
 * the model may write `<invoke name="...">...` as its answer; the daemon would then forward that to the owner and
 * nothing would run. This is tool-protocol syntax (tags and the `tool_use` JSON shape), not natural language, so
 * recognizing it is a structural fact about the text.
 */

import { t } from "../../i18n/index.js";

const TAG =
  /<\/?(?:antml:)?(?:function_calls|invoke|parameter|tool_use|tool_call|function_call|function_results|tool_result)\b/i;
const JSON_TOOL_USE = /"type"\s*:\s*"tool_use"/;

/** `true` when the text carries tool-call markup (it must never reach the owner as is). */
export function containsToolCallMarkup(text: string): boolean {
  return TAG.test(text) || JSON_TOOL_USE.test(text);
}

/**
 * Continuation turn the daemon sends to the model in the SAME session when the answer carried the markup: it sees
 * the results of the tools that already ran, so nothing is redone, and it really calls what it only wrote.
 */
export function toolMarkupContinuation(): string {
  return [
    t("agentChat.toolMarkup.continuationDaemon"),
    t("agentChat.toolMarkup.continuationCall"),
    t("agentChat.toolMarkup.continuationNoTool"),
  ].join("\n");
}

/**
 * Daemon note at the end of the turn retried in a fresh process and conversation (the markup came out twice). It
 * names the tools the earlier attempt already called so the model does not repeat them; daemon text, never the owner's.
 */
export function toolMarkupFreshRetryNote(toolsAlreadyCalled: readonly string[]): string {
  const names = [...new Set(toolsAlreadyCalled.map((name) => name.replace(/^mcp__[a-z-]+__/, "")))];
  return [
    t("agentChat.toolMarkup.retryDaemon"),
    names.length > 0
      ? t("agentChat.toolMarkup.retryToolsCalled", { names: names.join(", ") })
      : t("agentChat.toolMarkup.retryNoTool"),
    t("agentChat.toolMarkup.retryCall"),
  ].join("\n");
}

/**
 * Sent to the owner when neither the continuation nor the retry in a fresh process worked: nothing was done, with
 * no raw text and without asking the owner to type anything (the assistant should do what it can on its own).
 */
export const toolMarkupFallback = (): string => t("agentChat.toolMarkup.fallback");
