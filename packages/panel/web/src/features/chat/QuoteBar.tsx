import { useEffect, useRef, useState } from "react";
import { t } from "../../i18n/pt-BR.js";
import { useChatInternals } from "./chat-internals.js";
import type { Quote } from "./message-actions.js";

/** The author a quote names: the owner is "Você", the assistant is "Assistente". */
export const authorOf = (role: Quote["role"]): string =>
  role === "owner" ? t.chat.quote.authorOwner : t.chat.quote.authorAssistant;

/** How long a chip stays marked after the same message was quoted again. */
const FLASH_MS = 1200;

/**
 * The messages being answered, above the message box: one item per quote (a colored bar, the author, two lines of text
 * and its own close button). One or two items make the block grow; from the third on its height stays at two items and
 * the block scrolls inside. Tapping the text scrolls the history to the original; the close button only drops its quote.
 */
export function QuoteBar() {
  const { quotes, removeQuote, goTo, quoteFlash } = useChatInternals();
  const list = useRef<HTMLUListElement>(null);
  const [flashing, setFlashing] = useState<string | null>(null);

  useEffect(() => {
    if (quoteFlash === null) return;
    const chip = [...(list.current?.querySelectorAll<HTMLElement>("[data-quote-id]") ?? [])].find(
      (candidate) => candidate.dataset.quoteId === quoteFlash.id,
    );
    chip?.scrollIntoView?.({ block: "nearest" });
    setFlashing(quoteFlash.id);
    const timer = setTimeout(() => setFlashing(null), FLASH_MS);
    return () => clearTimeout(timer);
  }, [quoteFlash]);

  return (
    <section className="chat-quote-bar" aria-label={t.chat.quote.barLabel}>
      <ul ref={list} className="chat-quote-list">
        {quotes.map((quote) => (
          <li
            key={quote.id}
            className="chat-quote-item"
            data-role={quote.role}
            data-quote-id={quote.id}
            data-flash={flashing === quote.id ? "true" : undefined}
          >
            <button
              type="button"
              className="chat-quote-text"
              aria-label={t.chat.quote.goToItem(`${authorOf(quote.role)}: ${quote.excerpt}`)}
              onClick={() => void goTo(quote.id)}
            >
              <span className="chat-quote-author">{authorOf(quote.role)}</span>
              <span className="chat-quote-excerpt">{quote.excerpt}</span>
            </button>
            <button
              type="button"
              className="btn btn-quiet chat-quote-close"
              aria-label={t.chat.quote.close(authorOf(quote.role), quote.excerpt)}
              onClick={() => removeQuote(quote.id)}
            >
              <span aria-hidden="true">×</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
