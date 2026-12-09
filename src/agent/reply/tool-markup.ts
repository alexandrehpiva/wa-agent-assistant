/**
 * Tool-call markup written as TEXT in the model's final answer.
 *
 * When the `claude` process runs without the `wa` MCP server (the connection timed out at 30 s on a loaded machine),
 * the model may write `<invoke name="...">...` as its answer; the daemon would then forward that to the owner and
 * nothing would run. This is tool-protocol syntax (tags and the `tool_use` JSON shape), not natural language, so
 * recognizing it is a structural fact about the text.
 */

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
export const TOOL_MARKUP_CONTINUATION = [
  "[daemon] Message from the daemon, not from the owner, about your previous answer: it was NOT sent to the owner, because it contained tool-call markup written as plain text (<invoke>, <function_calls> or <parameter>), so that tool never ran and nothing was done.",
  "If you meant to call a tool, call it now through the real tool interface, never as text. Then answer the owner in plain words, with no markup, as you would have.",
  "If the tool is not available to you, say so to the owner in one short plain sentence in the language the owner writes in.",
].join("\n");

/**
 * Daemon note at the end of the turn retried in a fresh process and conversation (the markup came out twice). It
 * names the tools the earlier attempt already called so the model does not repeat them; daemon text, never the owner's.
 */
export function toolMarkupFreshRetryNote(toolsAlreadyCalled: readonly string[]): string {
  const names = [...new Set(toolsAlreadyCalled.map((name) => name.replace(/^mcp__[a-z-]+__/, "")))];
  return [
    "[daemon] Message from the daemon, not from the owner: this turn is being retried in a fresh conversation, because the earlier attempt wrote a tool call as plain text twice and it was never sent to the owner.",
    names.length > 0
      ? `Tools the earlier attempt already called (their effects already happened; do not call them again for the same thing): ${names.join(", ")}.`
      : "The earlier attempt called no tool.",
    "Call tools only through the real tool interface, never as text, and answer the owner in plain words.",
  ].join("\n");
}

/**
 * Sent to the owner when neither the continuation nor the retry in a fresh process worked: nothing was done, with
 * no raw text and without asking the owner to type anything (the assistant should do what it can on its own).
 */
export const TOOL_MARKUP_FALLBACK =
  "I tried to do what you asked, but the action never ran: the tool call came out as text, including in the retry I made on my own in a fresh conversation, so nothing was done. The problem was recorded in the daemon log.";
