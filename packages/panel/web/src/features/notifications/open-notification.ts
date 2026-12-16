import { notificationHref, subjectHref, UNPLACED_HREF } from "../../routes.js";
import type { ChatSheetApi } from "../chat/ChatProvider.js";
import { type AppNotification, type NotificationPlace, requestNotificationId } from "./notification-model.js";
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

/** Goes to a place a notification is about: the chat at the message, or the subject page at the pending item (the home list when the item is not in any subject yet). */
export function openPlace(place: NotificationPlace, chat: Pick<ChatSheetApi, "openAt">): void {
  if (place.kind === "chat") {
    chat.openAt(place.messageId);
    return;
  }
  const href = place.subjectId === null ? UNPLACED_HREF : subjectHref(place.subjectId);
  if (window.location.hash !== href) window.location.hash = href;
  showPendingRow(place.eventId);
}

/**
 * Takes the owner where a notification leads and marks it read: its detail page (every notification of the bell, the
 * banner, the browser and the push), or, for a target older than the page, straight to the chat or the pending item.
 */
export function openNotification(
  notification: Pick<AppNotification, "id" | "target">,
  store: NotificationStore,
  chat: Pick<ChatSheetApi, "openAt"> & Partial<Pick<ChatSheetApi, "modal" | "close">>,
): void {
  store.markRead(notification.id);
  const { target } = notification;
  if (target.kind !== "notification") {
    openPlace(target, chat);
    return;
  }
  const detail = notificationHref(target.notificationId);
  afterSheetClosed(chat, () => {
    if (window.location.hash !== detail) window.location.hash = detail;
  });
}

/** Opens the detail page of a request of the daemon by its key (the chip of a message about it leads here). */
export function openRequestPage(key: string, chat: Partial<Pick<ChatSheetApi, "modal" | "close">>): void {
  const href = notificationHref(requestNotificationId(key));
  afterSheetClosed(chat, () => {
    if (window.location.hash !== href) window.location.hash = href;
  });
}

/** How long to wait for the system back button the closing sheet presses, before going on without it. */
const SHEET_CLOSE_MS = 250;

/**
 * Runs `go` once the chat sheet is out of the way: on a phone the open sheet covers the page, so it is closed first, and
 * the page changes only after its own history step is gone (it would undo the change otherwise). Elsewhere it runs now.
 */
function afterSheetClosed(chat: Partial<Pick<ChatSheetApi, "modal" | "close">>, go: () => void): void {
  if (chat.modal !== true || chat.close === undefined) {
    go();
    return;
  }
  let done = false;
  const once = () => {
    if (done) return;
    done = true;
    window.removeEventListener("popstate", once);
    go();
  };
  window.addEventListener("popstate", once);
  setTimeout(once, SHEET_CLOSE_MS);
  chat.close();
}
