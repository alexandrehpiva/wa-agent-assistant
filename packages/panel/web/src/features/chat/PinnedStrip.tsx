import type { ChatPin } from "@wa-agent/contracts";
import { t } from "../../i18n/pt-BR.js";
import { authorOf } from "./QuoteBar.js";

/** The pinned messages (up to three) under the header: a tap goes to the message. */
export function PinnedStrip({
  pins,
  onGoTo,
}: {
  pins: readonly ChatPin[];
  onGoTo: (messageId: string) => void;
}) {
  if (pins.length === 0) return null;
  return (
    <section className="chat-pins" aria-label={t.chat.pins.label}>
      <ul className="chat-pins-list">
        {pins.map((pin) => {
          const who = authorOf(pin.role === "owner" ? "owner" : "assistant");
          return (
            <li key={pin.messageId}>
              <button
                type="button"
                className="chat-pin"
                aria-label={t.chat.pins.item(who, pin.excerpt)}
                onClick={() => onGoTo(pin.messageId)}
              >
                <span aria-hidden="true" className="chat-pin-icon">
                  ▾
                </span>
                <span className="chat-pin-text">{pin.excerpt}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
