import { useEffect, useRef, useState } from "react";
import { t } from "../../i18n/pt-BR.js";
import { formatClock, formatCountdown } from "../../i18n/time.js";
import { useChatSheet } from "../chat/ChatProvider.js";
import { type AppNotification, isWaiting } from "./notification-model.js";
import { useNotificationList, useNotificationServices } from "./notifications-context.js";
import { openNotification } from "./open-notification.js";

const SHOWN_MAX = 3;
const TICK_MS = 1000;

/**
 * What still waits for the owner and expires, kept in front of him under the top bar until it is answered, cancelled or
 * its deadline passes: the request, how much time is left and where to answer. A request the assistant asked on
 * WhatsApp is answered there (this panel shows it, it does not decide it); one of the chat is answered in the chat.
 * A chat one stays whether or not it was read, so it cannot be lost by closing the bell. A WhatsApp one can live for
 * hours (a late-messages card, a session question), so the owner dismisses it with "Entendi" and it leaves the banner.
 */
export function UrgentRequests() {
  const { store } = useNotificationServices();
  const { items } = useNotificationList();
  const chat = useChatSheet();
  // The clock is read at every render; the timer below only asks for one each second while something waits.
  const [, tick] = useState(0);
  const now = Date.now();

  const waiting = items.filter((item) => isWaiting(item, now) && (item.kind !== "request" || !item.read));
  const any = waiting.length > 0;

  useEffect(() => {
    if (!any) return;
    const timer = setInterval(() => tick((count) => count + 1), TICK_MS);
    return () => clearInterval(timer);
  }, [any]);

  // Announced once when a new one arrives; the ticking countdown is never read out.
  const announced = useRef(0);
  const [announcement, setAnnouncement] = useState("");
  useEffect(() => {
    if (waiting.length > announced.current && waiting[0]) setAnnouncement(waiting[0].title);
    announced.current = waiting.length;
  }, [waiting]);

  if (!any) return null;
  const shown = waiting.slice(0, SHOWN_MAX);
  return (
    <section className="urgent" aria-label={t.notifications.urgent.regionLabel}>
      <p className="sr-only" role="alert">
        {announcement}
      </p>
      <ul className="urgent-list">
        {shown.map((item) => (
          <Row
            key={item.id}
            item={item}
            now={now}
            onOpen={() => openNotification(item, store, chat)}
            onDismiss={() => store.markRead(item.id)}
          />
        ))}
      </ul>
      {waiting.length > SHOWN_MAX ? (
        <p className="urgent-more">{t.notifications.urgent.more(waiting.length - SHOWN_MAX)}</p>
      ) : null}
    </section>
  );
}

function Row({
  item,
  now,
  onOpen,
  onDismiss,
}: {
  item: AppNotification;
  now: number;
  onOpen: () => void;
  onDismiss: () => void;
}) {
  const deadline = item.urgent?.expiresAt ?? now;
  const onWhatsapp = item.kind === "request";
  return (
    <li className="urgent-row">
      <span className="urgent-mark">{t.notifications.urgent.urgentMark}</span>
      <span className="urgent-text">
        <strong>{item.title}</strong>
        <span>{item.body}</span>
        <span className="urgent-where">
          {onWhatsapp ? t.notifications.urgent.answerOnWhatsapp : t.notifications.urgent.answerInChat}
        </span>
      </span>
      <span className="urgent-time">
        <span aria-hidden="true">{t.notifications.urgent.remaining(formatCountdown(deadline - now))}</span>
        <span className="sr-only">{t.notifications.urgent.untilClock(formatClock(deadline))}</span>
      </span>
      {onWhatsapp ? (
        <button type="button" className="btn urgent-open" onClick={onDismiss}>
          {t.notifications.urgent.dismiss}
        </button>
      ) : (
        <button type="button" className="btn urgent-open" onClick={onOpen}>
          {t.notifications.urgent.openChat}
        </button>
      )}
    </li>
  );
}
