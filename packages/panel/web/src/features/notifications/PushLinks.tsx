import { decodePushTarget, PUSH_ID_PARAM, PUSH_TARGET_PARAM } from "@wa-agent/contracts";
import { useEffect, useRef } from "react";
import { useChatSheet } from "../chat/ChatProvider.js";
import { useNotificationServices } from "./notifications-context.js";
import { openNotification } from "./open-notification.js";
import { startPresenceReporter } from "./push-presence.js";

/** A message the service worker sends a window that is already open when the owner taps a push. */
export const PUSH_OPEN_MESSAGE = "wa-panel-push-open";
/** Sent to a window that is open but out of sight when an urgent push arrives: a notification cannot play the alarm. */
export const URGENT_SOUND_MESSAGE = "wa-panel-urgent-sound";

/**
 * What the page does for Web Push besides the toggle in the bell: it takes the owner where a tapped push points (the
 * same place the bell leads: the chat at the message, or the pending item), whether the panel was opened by the tap
 * (`/?push=...`, read once and removed from the address) or was already open (a message from the service worker); it
 * tells the panel server while this window is in front of the owner; and it registers this device's subscription again
 * on opening, so a server that lost it learns it. It renders nothing.
 */
export function PushLinks() {
  const { store, push, settings, alerter } = useNotificationServices();
  const chat = useChatSheet();
  const chatRef = useRef(chat);
  chatRef.current = chat;
  const waiting = useRef<{ id: string; target: NonNullable<ReturnType<typeof decodePushTarget>> } | null>(
    null,
  );

  const open = (id: string, target: NonNullable<ReturnType<typeof decodePushTarget>>) => {
    // The chat sheet is not there until the panel has loaded: the tap waits for it.
    if (target.kind === "chat" && !chatRef.current.available) {
      waiting.current = { id, target };
      return;
    }
    waiting.current = null;
    openNotification({ id, target }, store, chatRef.current);
  };
  const openRef = useRef(open);
  openRef.current = open;

  useEffect(() => {
    const here = new URL(window.location.href);
    const target = decodePushTarget(here.searchParams.get(PUSH_TARGET_PARAM));
    const id = here.searchParams.get(PUSH_ID_PARAM) ?? "push";
    if (here.searchParams.has(PUSH_TARGET_PARAM) || here.searchParams.has(PUSH_ID_PARAM)) {
      here.searchParams.delete(PUSH_TARGET_PARAM);
      here.searchParams.delete(PUSH_ID_PARAM);
      window.history.replaceState(window.history.state, "", `${here.pathname}${here.search}${here.hash}`);
    }
    if (target !== null) openRef.current(id, target);

    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: unknown; url?: unknown } | null;
      if (data?.type === URGENT_SOUND_MESSAGE) {
        if (settings.get().sound) alerter.playUrgentSound();
        return;
      }
      if (data?.type !== PUSH_OPEN_MESSAGE || typeof data.url !== "string") return;
      const url = new URL(data.url, window.location.origin);
      const opened = decodePushTarget(url.searchParams.get(PUSH_TARGET_PARAM));
      if (opened !== null) openRef.current(url.searchParams.get(PUSH_ID_PARAM) ?? "push", opened);
    };
    navigator.serviceWorker?.addEventListener("message", onMessage);
    const stopReporting = startPresenceReporter();
    void push.refresh();
    return () => {
      navigator.serviceWorker?.removeEventListener("message", onMessage);
      stopReporting();
    };
  }, [push, settings, alerter]);

  const available = chat.available;
  useEffect(() => {
    if (available && waiting.current !== null) openRef.current(waiting.current.id, waiting.current.target);
  }, [available]);

  return null;
}
