import { type MouseEvent, type PointerEvent, type RefObject, useCallback, useEffect, useRef } from "react";
import { createSwipeRecognizer, SWIPE, type SwipeView } from "./swipe-reply.js";

/** One short vibration when the drag reaches the threshold. */
const VIBRATION_MS = 15;

/** Parts of a bubble that scroll or take taps on their own: a drag that starts on one is theirs, not the gesture's. */
const OWN_GESTURE = ".chat-table-wrap, .chat-code-body, audio, input, textarea, select";

interface Options {
  /** Touch only: a mouse has the arrow beside the message. */
  enabled: boolean;
  /** The drag was let go past the threshold. */
  onReply: () => void;
  /** The finger stayed down for `LONG_PRESS_MS` without moving. */
  onLongPress: () => void;
}

const prefersReducedMotion = (): boolean =>
  window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

/**
 * Wires the drag-to-reply gesture to the row of a message. The recognizer (`swipe-reply.ts`) decides; this draws what it
 * says straight on the elements (a transform on the bubble and a variable for the icon), so the screen does not render
 * again on every move, and it handles the long press that opens the options.
 */
export function useSwipeToReply(row: RefObject<HTMLElement | null>, options: Options) {
  const recognizer = useRef(createSwipeRecognizer());
  const pointer = useRef<number | null>(null);
  const longPress = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressClick = useRef(false);
  const latest = useRef(options);
  latest.current = options;

  const clearLongPress = useCallback(() => {
    if (longPress.current !== null) clearTimeout(longPress.current);
    longPress.current = null;
  }, []);
  useEffect(() => clearLongPress, [clearLongPress]);

  const draw = useCallback(
    (view: Pick<SwipeView, "offset" | "progress">, animate: boolean) => {
      const element = row.current;
      const bubble = element?.querySelector<HTMLElement>(".chat-bubble-wrap");
      if (!element || !bubble) return;
      bubble.style.transition =
        animate && !prefersReducedMotion() ? `transform ${SWIPE.RETURN_MS}ms ease-out` : "none";
      bubble.style.transform = view.offset > 0 ? `translateX(${view.offset}px)` : "";
      element.style.setProperty("--swipe-progress", String(view.progress));
      element.dataset.swiping = view.progress > 0 || view.offset > 0 ? "true" : "false";
    },
    [row],
  );

  const finish = useCallback(
    (replied: boolean) => {
      clearLongPress();
      pointer.current = null;
      draw({ offset: 0, progress: 0 }, true);
      if (replied) latest.current.onReply();
    },
    [clearLongPress, draw],
  );

  return {
    onPointerDown(event: PointerEvent<HTMLElement>) {
      if (!latest.current.enabled || event.pointerType !== "touch" || pointer.current !== null) return;
      if ((event.target as Element).closest(OWN_GESTURE)) return;
      suppressClick.current = false;
      pointer.current = event.pointerId;
      recognizer.current.start(event.clientX, event.clientY);
      if (recognizer.current.phase === "rejected") return;
      clearLongPress();
      longPress.current = setTimeout(() => {
        longPress.current = null;
        if (!recognizer.current.stillForLongPress) return;
        recognizer.current.cancel();
        pointer.current = null;
        suppressClick.current = true;
        latest.current.onLongPress();
      }, SWIPE.LONG_PRESS_MS);
    },
    onPointerMove(event: PointerEvent<HTMLElement>) {
      if (pointer.current !== event.pointerId) return;
      const view = recognizer.current.move(event.clientX, event.clientY);
      if (view.phase !== "undecided") clearLongPress();
      if (view.phase === "rejected") {
        pointer.current = null;
        draw({ offset: 0, progress: 0 }, false);
        return;
      }
      if (view.phase !== "dragging") return;
      suppressClick.current = true;
      draw(view, false);
      if (view.vibrate) navigator.vibrate?.(VIBRATION_MS);
    },
    onPointerUp(event: PointerEvent<HTMLElement>) {
      if (pointer.current !== event.pointerId) return;
      finish(recognizer.current.end().replied);
    },
    onPointerCancel(event: PointerEvent<HTMLElement>) {
      if (pointer.current !== event.pointerId) return;
      recognizer.current.cancel();
      finish(false);
    },
    /** A drag or a long press ends with a click on whatever is under the finger: that click is not a tap. */
    onClickCapture(event: MouseEvent<HTMLElement>) {
      // The sheet of options is drawn in a portal but its clicks still bubble here: they are not the finger's lift.
      if (!suppressClick.current || !event.currentTarget.contains(event.target as Node)) return;
      suppressClick.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
    /** The browser's own long-press menu would cover the options this gesture opens. */
    onContextMenu(event: MouseEvent<HTMLElement>) {
      if (latest.current.enabled) event.preventDefault();
    },
  };
}
