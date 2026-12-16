import { useSyncExternalStore } from "react";

/** The widest screen that counts as a phone: the layout's own breakpoint (`layout.css`). */
export const PHONE_QUERY = "(max-width: 860px)";
const COARSE_POINTER_QUERY = "(pointer: coarse)";

function subscribeTo(query: string) {
  return (listener: () => void) => {
    if (typeof window.matchMedia !== "function") return () => undefined;
    const list = window.matchMedia(query);
    list.addEventListener("change", listener);
    return () => list.removeEventListener("change", listener);
  };
}

function snapshotOf(query: string): () => boolean {
  return () => (typeof window.matchMedia === "function" ? window.matchMedia(query).matches : false);
}

const subscribePhone = subscribeTo(PHONE_QUERY);
const phoneSnapshot = snapshotOf(PHONE_QUERY);
const subscribeCoarse = subscribeTo(COARSE_POINTER_QUERY);
const coarseSnapshot = snapshotOf(COARSE_POINTER_QUERY);

/** Whether the screen is a phone: the chat is then a full sheet instead of a side panel. */
export const usePhone = (): boolean => useSyncExternalStore(subscribePhone, phoneSnapshot);

/** Whether the main pointer is a finger: Enter then adds a line (the send button sends) and no keyboard is forced open. */
export const useCoarsePointer = (): boolean => useSyncExternalStore(subscribeCoarse, coarseSnapshot);
