import { useEffect, useRef, useState } from "react";
import { t } from "../../i18n/pt-BR.js";
import { formatClock, formatCountdown } from "../../i18n/time.js";
import { HOME_HREF, useRoute } from "../../routes.js";
import { useChatSheet } from "../chat/ChatProvider.js";
import { type AppNotification, isStrongWaiting } from "./notification-model.js";
import { useNotificationList, useNotificationServices } from "./notifications-context.js";
import { openNotification } from "./open-notification.js";

const TICK_MS = 1000;
/** Nothing strong waits now, but a request with hours left may cross into the strong window: look again at this pace. */
const SLOW_TICK_MS = 30_000;

/**
 * What still waits for the owner and expires soon (a decision of sending, approving or a code, or a deadline within an
 * hour: `isStrongAlert`), kept in front of him under the top bar until it is answered, cancelled or its deadline passes.
 * It never takes the screen: by default it is one line (how many wait and the shortest deadline) that opens the list on
 * demand, the list has a height of its own and scrolls inside, the most urgent first and in evidence, and on the detail
 * page of a notification it shrinks to a single line that leads back to the list, so it does not cover what is being
 * read. A request with hours left (a session question) is not here: it waits in the bell. A WhatsApp one is dismissed
 * with "Entendi".
 */
export function UrgentRequests() {
  const { store } = useNotificationServices();
  const { items } = useNotificationList();
  const chat = useChatSheet();
  const route = useRoute();
  const [expanded, setExpanded] = useState(false);
  // The clock is read at every render; the timer below only asks for one while something waits.
  const [, tick] = useState(0);
  const now = Date.now();

  const waiting = items
    .filter((item) => isStrongWaiting(item, now) && (item.kind !== "request" || !item.read))
    .sort((a, b) => (a.urgent?.expiresAt ?? 0) - (b.urgent?.expiresAt ?? 0));
  const any = waiting.length > 0;
  const anyWaiting = items.some((item) => item.urgent !== undefined && !item.urgent.settled);

  useEffect(() => {
    if (!anyWaiting) return;
    const timer = setInterval(() => tick((count) => count + 1), any ? TICK_MS : SLOW_TICK_MS);
    return () => clearInterval(timer);
  }, [any, anyWaiting]);

  // Opening a notification (here or by a push) folds the banner: it is back as one line when the owner returns.
  const onDetail = route.kind === "notification";
  useEffect(() => {
    if (onDetail) setExpanded(false);
  }, [onDetail]);

  // Announced once when a new one arrives; the ticking countdown is never read out.
  const announced = useRef(0);
  const [announcement, setAnnouncement] = useState("");
  useEffect(() => {
    if (waiting.length > announced.current && waiting[0]) setAnnouncement(waiting[0].title);
    announced.current = waiting.length;
  }, [waiting]);

  if (!any) return null;
  const first = waiting[0] as AppNotification;
  const shortest = (first.urgent?.expiresAt ?? now) - now;
  const open = expanded && !onDetail;

  if (onDetail) {
    return (
      <section className="urgent" data-mode="line" aria-label={t.notifications.urgent.regionLabel}>
        <p className="sr-only" role="alert">
          {announcement}
        </p>
        <div className="urgent-bar">
          <span className="urgent-summary">{t.notifications.urgent.summary(waiting.length)}</span>
          <button
            type="button"
            className="btn urgent-open"
            onClick={() => {
              setExpanded(true);
              window.location.hash = HOME_HREF;
            }}
          >
            {t.notifications.urgent.toList}
          </button>
        </div>
      </section>
    );
  }

  return (
    <section
      className="urgent"
      data-mode={open ? "open" : "compact"}
      aria-label={t.notifications.urgent.regionLabel}
    >
      <p className="sr-only" role="alert">
        {announcement}
      </p>
      <div className="urgent-bar">
        <span className="urgent-mark">{t.notifications.urgent.urgentMark}</span>
        <span className="urgent-summary">
          {t.notifications.urgent.summary(waiting.length)}
          <span className="urgent-shortest" aria-hidden="true">
            {" · "}
            {t.notifications.urgent.shortest(formatCountdown(shortest))}
          </span>
        </span>
        <button
          type="button"
          className="btn urgent-open"
          aria-expanded={open}
          onClick={() => setExpanded((value) => !value)}
        >
          {open ? t.notifications.urgent.collapse : t.notifications.urgent.expand}
        </button>
      </div>
      {open ? (
        <ul className="urgent-list">
          {waiting.map((item, index) => (
            <Row
              key={item.id}
              item={item}
              now={now}
              first={index === 0}
              onOpen={() => {
                setExpanded(false);
                openNotification(item, store, chat);
              }}
              onDismiss={() => store.markRead(item.id)}
            />
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function Row({
  item,
  now,
  first,
  onOpen,
  onDismiss,
}: {
  item: AppNotification;
  now: number;
  first: boolean;
  onOpen: () => void;
  onDismiss: () => void;
}) {
  const deadline = item.urgent?.expiresAt ?? now;
  // A long request of the daemon (a late-messages card, a session question) may be left waiting: it can be dismissed.
  const dismissable = item.kind === "request";
  return (
    <li className="urgent-row" data-first={first ? "true" : undefined}>
      <span className="urgent-text">
        <strong>{item.title}</strong>
        <span>{item.body}</span>
        <span className="urgent-where">{t.notifications.urgent.openHint}</span>
      </span>
      <span className="urgent-time">
        <span aria-hidden="true">{t.notifications.urgent.remaining(formatCountdown(deadline - now))}</span>
        <span className="sr-only">{t.notifications.urgent.untilClock(formatClock(deadline))}</span>
      </span>
      <button type="button" className="btn urgent-open" onClick={onOpen}>
        {t.notifications.urgent.open}
      </button>
      {dismissable ? (
        <button type="button" className="btn urgent-open" onClick={onDismiss}>
          {t.notifications.urgent.dismiss}
        </button>
      ) : null}
    </li>
  );
}
