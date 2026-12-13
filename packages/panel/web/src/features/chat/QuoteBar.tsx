import { t } from "../../i18n/pt-BR.js";
import type { Quote } from "./message-actions.js";

/** The author a quote names: the owner is "Você", the assistant is "Assistente". */
export const authorOf = (role: Quote["role"]): string =>
  role === "owner" ? t.chat.quote.authorOwner : t.chat.quote.authorAssistant;

/** The message being answered, above the message box: a colored bar, the author, two lines of text and a close button. */
export function QuoteBar({ quote, onClose }: { quote: Quote; onClose: () => void }) {
  return (
    <section className="chat-quote-bar" data-role={quote.role} aria-label={t.chat.quote.barLabel}>
      <div className="chat-quote-text">
        <span className="chat-quote-author">{authorOf(quote.role)}</span>
        <span className="chat-quote-excerpt">{quote.excerpt}</span>
      </div>
      <button
        type="button"
        className="btn btn-quiet chat-quote-close"
        aria-label={t.chat.quote.close}
        onClick={onClose}
      >
        <span aria-hidden="true">×</span>
      </button>
    </section>
  );
}
