import { notificationHref, subjectHref, UNPLACED_HREF } from "../../routes.js";
import type { ChatSheetApi } from "../chat/ChatProvider.js";
import type { AppNotification } from "./notification-model.js";
import type { NotificationStore } from "./notification-store.js";

const FLASH_MS = 2200;
const FIND_FOR_MS = 2000;
const FIND_EVERY_MS = 100;

/** Once the subject page is on screen: scrolls to the pending item, puts the keyboard on it and marks it for a moment. */
function showPendingRow(eventId: string): void {
  const startedAt = Date.now();
  const look = () => {
    const row = [...document.querySelectorAll<HTMLElement>("[data-pending-id]")].find(
      (candidate) => candidate.dataset.pendingId === eventId,
    );
    if (!row) {
      if (Date.now() - startedAt < FIND_FOR_MS) setTimeout(look, FIND_EVERY_MS);
      return;
    }
    row.scrollIntoView?.({ block: "center" });
    row.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
    row.dataset.flash = "true";
    setTimeout(() => delete row.dataset.flash, FLASH_MS);
  };
  look();
}

/**
 * Takes the owner to what a notification is about and marks it read: the chat at the message, or the subject page at
 * the pending item (the home list when the item is not in any subject yet).
 */
export function openNotification(
  notification: Pick<AppNotification, "id" | "target">,
  store: NotificationStore,
  chat: Pick<ChatSheetApi, "openAt">,
): void {
  store.markRead(notification.id);
  const { target } = notification;
  if (target.kind === "chat") {
    chat.openAt(target.messageId);
    return;
  }
  if (target.kind === "notification") {
    const detail = notificationHref(target.notificationId);
    if (window.location.hash !== detail) window.location.hash = detail;
    return;
  }
  const href = target.subjectId === null ? UNPLACED_HREF : subjectHref(target.subjectId);
  if (window.location.hash !== href) window.location.hash = href;
  showPendingRow(target.eventId);
}
