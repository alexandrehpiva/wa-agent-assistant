/**
 * `wa_editor_quit_vscode`: quits VS Code after the human gate (TOTP).
 */
import { z } from "zod";
import type { AssistantModuleDescriptor, HumanGate } from "../core/agent-ports.js";
import { WaError } from "../core/types.js";
import { t } from "../i18n/index.js";
import { type QuitVscodePorts, quitVisualStudioCode, realQuitVscodePorts } from "./quit-vscode.js";

export interface EditorQuitBinding {
  gate: HumanGate;
  ports?: QuitVscodePorts;
}

let bound: EditorQuitBinding | null = null;

export function bindEditorQuit(binding: EditorQuitBinding | null): void {
  bound = binding;
}

const quitInput = z.strictObject({
  confirm: z.literal(true).describe("Must be true; acknowledges quitting Visual Studio Code."),
});

export const editorControlModule: AssistantModuleDescriptor = {
  name: "editor-control",
  rpcRoutes: {
    editorQuitVscode: {
      schema: quitInput,
      actors: ["assistant", "cli"],
      call: async () => {
        if (!bound) throw new WaError("UNSUPPORTED", "editor quit is not wired on this daemon");
        await bound.gate.require(
          "editor.quit.vscode",
          {
            app: "Visual Studio Code",
            reason: t("memory.editorControlDescriptor.quitReason"),
          },
          "assistant",
        );
        return quitVisualStudioCode(bound.ports ?? realQuitVscodePorts());
      },
    },
  },
  mcpTools: [
    {
      name: "wa_editor_quit_vscode",
      title: "Quit Visual Studio Code",
      description:
        "Quits Visual Studio Code (not Cursor) after the owner confirms with the authenticator code. Use when a Claude Code session must release its JSONL so wa_claude_session_append can run, or before reopening a clean tab. Pass confirm:true.",
      rpcMethod: "editorQuitVscode",
      profiles: ["assistant"],
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: quitInput,
    },
  ],
  cliCommands: [],
};
