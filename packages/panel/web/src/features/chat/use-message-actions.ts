import type { ChatMessage } from "@wa-agent/contracts";
import { useCallback } from "react";
import { chatFileUrl } from "../../api/client.js";
import { t } from "../../i18n/pt-BR.js";
import { subjectHref } from "../../routes.js";
import type { ChatInternals } from "./chat-internals.js";
import { copyToClipboard } from "./markdown/CodeBlock.js";
import { filesOf, MessageAction, quoteOf } from "./message-actions.js";

/** Starts the download of a file with a link that is not on screen. */
function downloadFile(id: string, name: string) {
  const link = document.createElement("a");
  link.href = chatFileUrl(id);
  link.download = name;
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
}

/**
 * What each option of a message does: quote it into the message box, copy its text or its Markdown, download its files,
 * pin or unpin it, or go to its subject. The result of each is told in the short line above the message box.
 */
export function useMessageActions(internals: ChatInternals) {
  const { controller, addQuote, focusInput, notify, phone, close } = internals;
  return useCallback(
    async (action: MessageAction, message: ChatMessage, plainText: string) => {
      switch (action) {
        case MessageAction.Reply: {
          const quote = quoteOf(message);
          if (quote === null) return;
          if (addQuote(quote) === "full") return;
          // The box takes the keyboard after the bar is drawn.
          setTimeout(focusInput, 0);
          return;
        }
        case MessageAction.CopyText:
          notify((await copyToClipboard(plainText)) ? t.chat.options.copied : t.chat.options.copyFailed);
          return;
        case MessageAction.CopyMarkdown:
          notify((await copyToClipboard(message.text)) ? t.chat.options.copied : t.chat.options.copyFailed);
          return;
        case MessageAction.Download:
          for (const file of filesOf(message)) if (file.available) downloadFile(file.id, file.name);
          return;
        case MessageAction.Pin:
        case MessageAction.Unpin: {
          const pinning = action === MessageAction.Pin;
          const outcome = await (pinning ? controller.pin(message.id) : controller.unpin(message.id));
          notify(
            outcome === "done"
              ? pinning
                ? t.chat.options.pinned
                : t.chat.options.unpinned
              : outcome === "too_many_pins"
                ? t.chat.options.tooManyPins
                : t.chat.options.pinFailed,
          );
          return;
        }
        case MessageAction.ViewSubject:
          if (message.subjectId === null) return;
          window.location.hash = subjectHref(message.subjectId);
          // A phone's open sheet covers the screen it would show.
          if (phone) close();
          return;
      }
    },
    [controller, addQuote, focusInput, notify, phone, close],
  );
}
