import { createContext, useContext } from "react";
import type { usePendingRefs } from "../composer/use-pending-refs.js";
import type { Quote } from "./message-actions.js";
import type { Attachments } from "./use-attachments.js";
import type { ChatController } from "./use-chat-controller.js";

/** The result of sending a voice note: it went out, or why it did not (a key of `t.chat.voice.sendErrors`). */
export type VoiceSendResult = { ok: true } | { ok: false; code: string };

/** A request to scroll to a message and highlight it; a new `nonce` asks again for the same message. */
export interface JumpRequest {
  id: string;
  nonce: number;
}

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
  /** The files being attached to the message in the box. */
  attachments: Attachments;
  /** The message being answered, or `null`. */
  quote: Quote | null;
  setQuote(quote: Quote | null): void;
  /** Puts the keyboard in the message box. */
  focusInput(): void;
  /** A short line above the message box that fades by itself (copied, pinned, and so on). */
  toast: string | null;
  notify(text: string): void;
  /** Scrolls to a message (fetching the page around it when it is not loaded) and highlights it. */
  jump: JumpRequest | null;
  goTo(messageId: string): Promise<boolean>;
  /** Quoted originals found missing: their bubbles show the excerpt as unavailable and are not clickable. */
  missingOriginals: ReadonlySet<string>;
  /** Uploads a voice note and sends it as a message of the chat. */
  sendVoice(
    file: File,
    options: { onProgress: (fraction: number) => void; replyTo: Quote | null },
  ): Promise<VoiceSendResult>;
}

export const InternalsContext = createContext<ChatInternals | null>(null);

export function useChatInternals(): ChatInternals {
  const internals = useContext(InternalsContext);
  if (!internals) throw new Error("ChatProvider is missing");
  return internals;
}
