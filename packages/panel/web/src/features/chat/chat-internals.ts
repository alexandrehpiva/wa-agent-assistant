import { createContext, useContext } from "react";
import type { usePendingRefs } from "../composer/use-pending-refs.js";
import type { ChatController } from "./use-chat-controller.js";

/** Everything the sheet itself needs; not for the rest of the panel. */
export interface ChatInternals {
  controller: ChatController;
  phone: boolean;
  draft: string;
  setDraft(text: string): void;
  /** A text waiting for the owner's answer to "replace what is written?". */
  draftConflict: string | null;
  answerConflict(replace: boolean): void;
  contextSubject: { id: string; title: string } | null;
  removeContext(): void;
  refs: ReturnType<typeof usePendingRefs>;
  close(): void;
}

export const InternalsContext = createContext<ChatInternals | null>(null);

export function useChatInternals(): ChatInternals {
  const internals = useContext(InternalsContext);
  if (!internals) throw new Error("ChatProvider is missing");
  return internals;
}
