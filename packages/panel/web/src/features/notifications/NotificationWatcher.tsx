import { chatSseDataSchema } from "@wa-agent/contracts";
import { useCallback, useEffect, useRef } from "react";
import { useApi, useChatBus } from "../../data/context.js";
import { ALL_SUBJECTS_SCOPE, queryKeys } from "../../data/keys.js";
import { useQuery } from "../../data/use-query.js";
import { useRoute } from "../../routes.js";
import { useChatSheet } from "../chat/ChatProvider.js";
import { usePendingEvents } from "../subject/use-events.js";
import { isStrongWaiting } from "./notification-model.js";
import { useNotificationServices } from "./notifications-context.js";
import { openNotification } from "./open-notification.js";
import {
  type Candidate,
  candidateOfChatEvent,
  candidateOfNotification,
  candidateOfPending,
  settledIdOf,
} from "./sources.js";

const looking = (): boolean => document.visibilityState === "visible" && document.hasFocus();

/**
 * Turns what the panel already receives into notifications: the `chat` events of the live stream (requests for a yes or
 * a code, and the answers and files the assistant itself marked as needing attention), the open pending items the
 * assistant marked (read again whenever the stream says an event changed) and the direct notifications the assistant
 * sent on purpose (stored by the panel server and read again whenever the stream says one was added; what a device
 * missed while it was closed is listed, unread and silent, when it opens). The rule is in `sources.ts`; it adds no
 * source of its own and never reads the words of a message. What the owner is looking
 * at right now (the tab in front, the chat open, or the subject page of the item) is listed as read and makes no
 * sound; the rest is listed as unread and gets the alerts he chose. It renders nothing.
 */
export function NotificationWatcher() {
  const bus = useChatBus();
  const chat = useChatSheet();
  const route = useRoute();
  const { store, settings, alerter } = useNotificationServices();
  const chatRef = useRef(chat);
  chatRef.current = chat;
  const routeRef = useRef(route);
  routeRef.current = route;

  const deliver = (candidate: Candidate, seenByOwner: boolean) => {
    if (!store.add(candidate, { read: seenByOwner })) return;
    if (seenByOwner) return;
    const choices = settings.get();
    // What waits for an action and expires soon gets the alarm, the long vibration and a notification that stays.
    // A request with hours left (a session question) is listed and pushed quietly; only the short ones sound the alarm.
    const urgent = isStrongWaiting(candidate, Date.now());
    if (choices.sound) {
      if (urgent) alerter.playUrgentSound();
      else alerter.playSound();
    }
    if (choices.vibration) {
      if (urgent) alerter.vibrateUrgent();
      else alerter.vibrate();
    }
    if (choices.browser && !looking()) {
      alerter.showBrowser({
        title: candidate.title,
        body: candidate.body,
        tag: candidate.id,
        urgent,
        onClick: () => openNotification(candidate, store, chatRef.current),
      });
    }
  };
  const deliverRef = useRef(deliver);
  deliverRef.current = deliver;

  useEffect(
    () =>
      bus.subscribe((raw) => {
        let value: unknown;
        try {
          value = JSON.parse(raw);
        } catch {
          return;
        }
        const parsed = chatSseDataSchema.safeParse(value);
        if (!parsed.success) return;
        const settled = settledIdOf(parsed.data);
        if (settled !== null) {
          store.markRead(settled);
          store.settle(settled);
          alerter.closeBrowser(settled);
        }
        const candidate = candidateOfChatEvent(parsed.data);
        if (candidate === null) return;
        deliverRef.current(candidate, looking() && chatRef.current.isOpen);
      }),
    [bus, store, alerter],
  );

  const pending = usePendingEvents(ALL_SUBJECTS_SCOPE, "pending_open");
  const known = useRef<Set<string> | null>(null);
  const events = pending.data?.events;
  useEffect(() => {
    if (!events) return;
    // The first reading is the starting point: what was already open when the screen opened is not news.
    const first = known.current === null;
    const before = known.current ?? new Set<string>();
    known.current = before;
    for (const event of events) {
      if (before.has(event.id)) continue;
      before.add(event.id);
      if (first) continue;
      const candidate = candidateOfPending(event, Date.now());
      if (candidate === null) continue;
      const here =
        candidate.target.kind === "pending" &&
        routeRef.current.kind === "subject" &&
        routeRef.current.id === candidate.target.subjectId;
      deliverRef.current(candidate, looking() && here);
    }
  }, [events]);

  const api = useApi();
  const fetchNotifications = useCallback(() => api.listNotifications(), [api]);
  const direct = useQuery(queryKeys.notifications, fetchNotifications);
  const seenDirect = useRef<Set<string> | null>(null);
  const notifications = direct.data;
  useEffect(() => {
    if (!notifications) return;
    // What this device missed (it was closed, or the first reading) is listed unread and silent, oldest first so the
    // newest ends on top; what arrives afterwards sounds like any other. The store keeps one entry per stored id.
    const first = seenDirect.current === null;
    const before = seenDirect.current ?? new Set<string>();
    seenDirect.current = before;
    for (const notification of [...notifications].reverse()) {
      const candidate = candidateOfNotification(notification);
      if (candidate.urgent?.settled === true) {
        // The request ended (answered, expired or cancelled): it stops being urgent here and on the system tray.
        before.add(notification.id);
        store.add(candidate, { read: true });
        store.settle(notification.id);
        alerter.closeBrowser(notification.id);
        continue;
      }
      if (before.has(notification.id)) continue;
      before.add(notification.id);
      if (first) store.add(candidate, { read: false });
      else deliverRef.current(candidate, looking() && chatRef.current.isOpen);
    }
  }, [notifications, store, alerter]);

  return null;
}
