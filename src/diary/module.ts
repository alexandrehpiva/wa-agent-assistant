/**
 * Descriptor of the `wa_diary_summary` tool (T0, read-only): aggregated summary of the problem diary. The
 * result has only counters, kinds, tool names and tiers (nothing the owner wrote), so it does not
 * taint the run. Only the `assistant` actor; storage is bound by the daemon (`bindDiary`).
 */
import type { AssistantModuleDescriptor } from "../core/agent-ports.js";
import { WaError } from "../core/types.js";
import type { DiaryStore } from "./store.js";
import { type DiarySummaryInput, diarySummaryInput, summarizeDiaryForTool } from "./summary.js";

interface DiaryBinding {
  store: DiaryStore;
  now: () => number;
}

let bound: DiaryBinding | null = null;

export function bindDiary(binding: DiaryBinding | null): void {
  bound = binding;
}

export const diaryModule: AssistantModuleDescriptor = {
  name: "diary",
  rpcRoutes: {
    diarySummary: {
      schema: diarySummaryInput,
      actors: ["assistant"],
      call: async (input) => {
        if (!bound) throw new WaError("UNSUPPORTED", "the problem diary is not started");
        return summarizeDiaryForTool(bound.store, input as DiarySummaryInput, bound.now());
      },
    },
  },
  mcpTools: [
    {
      name: "wa_diary_summary",
      title: "Summary of the assistant's recent problems",
      description:
        "Counts of recent problems by kind (denied or expired approvals, tool errors, access denied, session and launch errors), tool name and tier. Contains no message text. Use it to suggest improvements from patterns.",
      inputSchema: diarySummaryInput,
      rpcMethod: "diarySummary",
      profiles: ["assistant"],
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
  ],
  cliCommands: [],
};
