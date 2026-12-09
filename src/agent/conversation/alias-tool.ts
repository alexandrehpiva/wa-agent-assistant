/**
 * Tool `wa_sessions_alias_set`: the owner gives a session a nickname in any wording ("when I say zap I mean the MCP
 * session", "call the lab test session lab"); the MODEL understands the sentence and calls the tool with the nickname
 * and the session, so no phrase regex is needed. The daemon validates the call (`ConversationService.setAlias`):
 * owner turn, nickname written literally in the owner's message, valid nickname shape, existing session and, in a
 * tainted turn, the session also named in the owner's words.
 */
import { z } from "zod";
import type { AssistantModuleDescriptor } from "../../core/agent-ports.js";
import { WaError } from "../../core/types.js";
import type { AliasResult } from "./service.js";

export interface AliasToolBinding {
  set(input: { session: string; alias: string }, runId: string | null): Promise<AliasResult>;
}

let bound: AliasToolBinding | null = null;

export function bindAliasTool(binding: AliasToolBinding | null): void {
  bound = binding;
}

export const aliasSetInput = z.strictObject({
  /** Session name or id, as the owner said it or as shown in `<conversation_state>`. */
  session: z.string().min(1).max(200),
  /** The nickname, exactly as the owner wrote it (2 to 40 characters, up to 4 words). */
  alias: z.string().min(1).max(80),
});

export const aliasModule: AssistantModuleDescriptor = {
  name: "session-alias",
  rpcRoutes: {
    sessionsAliasSet: {
      schema: aliasSetInput,
      actors: ["assistant"],
      call: async (input, ctx) => {
        if (!bound) throw new WaError("UNSUPPORTED", "the conversation thread is not running");
        return bound.set(aliasSetInput.parse(input), ctx.runId);
      },
    },
  },
  mcpTools: [
    {
      name: "wa_sessions_alias_set",
      title: "Save a nickname for a session",
      description:
        "Use when the owner gives a session a nickname, in any wording or by voice (for example 'when I say zap, I mean the WhatsApp Web MCP session' or 'call the lab test session lab'). Pass the nickname exactly as he wrote it and the session by name or id. The daemon saves it only if the nickname is written in his message of this turn and the session exists; afterwards writing the nickname counts as naming the session. Never invent a nickname he did not give.",
      inputSchema: aliasSetInput,
      rpcMethod: "sessionsAliasSet",
      profiles: ["assistant"],
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
  ],
  cliCommands: [],
};
