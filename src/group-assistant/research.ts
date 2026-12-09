/**
 * Basis of the group assistant's output check: what the model read on the web in this run. A URL the model only
 * requested (and the call failed) does NOT count: an invented link does not become a "basis".
 */
import { isWebContentTool } from "../agent/runner/stream-parser.js";
import type { ClaudeEvent } from "../core/agent-ports.js";

export interface ResearchCollector {
  onEvent(event: ClaudeEvent): void;
  readonly usedWeb: boolean;
  readonly research: string;
}

export function createResearchCollector(capChars: number): ResearchCollector {
  let usedWeb = false;
  let research = "";
  const requestedUrls = new Map<string, string>();
  return {
    onEvent(event) {
      if (event.type === "tool_use" && isWebContentTool(event.name)) {
        usedWeb = true;
        const input = event.input as { url?: unknown } | null;
        if (typeof input?.url === "string") requestedUrls.set(event.toolUseId, input.url);
      } else if (event.type === "tool_result") {
        const url = requestedUrls.get(event.toolUseId);
        requestedUrls.delete(event.toolUseId);
        if (url !== undefined && !event.isError) research += `\n${url}`;
        if (event.content && research.length < capChars) research += `\n${event.content}`;
      }
    },
    get usedWeb() {
      return usedWeb;
    },
    get research() {
      return research;
    },
  };
}
