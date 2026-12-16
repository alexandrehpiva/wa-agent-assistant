import { type PointerEvent, type RefObject, useRef } from "react";

/** How far (px) the sheet must be pulled down to close, or how fast (px per ms) it must be flicked. */
export const CLOSE_DISTANCE_PX = 110;
export const CLOSE_VELOCITY = 0.6;

interface Drag {
  pointerId: number;
  startY: number;
  startAt: number;
  offset: number;
}

/**
 * Lets a handle pull the sheet down to close it. The sheet follows the finger (a transform on the element, so the
 * page does not re-render on every move) and either closes, past the distance or a quick flick, or springs back.
 */
export function useDragToClose(sheet: RefObject<HTMLElement | null>, onClose: () => void) {
  const drag = useRef<Drag | null>(null);

  const apply = (offset: number, animate: boolean) => {
    const element = sheet.current;
    if (!element) return;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
    element.style.transition = animate && !reduced ? "transform 0.18s ease-out" : "none";
    element.style.transform = offset > 0 ? `translateY(${offset}px)` : "";
  };

  return {
    onPointerDown(event: PointerEvent<HTMLElement>) {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      drag.current = {
        pointerId: event.pointerId,
        startY: event.clientY,
        startAt: event.timeStamp,
        offset: 0,
      };
      event.currentTarget.setPointerCapture?.(event.pointerId);
    },
    onPointerMove(event: PointerEvent<HTMLElement>) {
      const current = drag.current;
      if (!current || current.pointerId !== event.pointerId) return;
      current.offset = Math.max(0, event.clientY - current.startY);
      apply(current.offset, false);
    },
    onPointerUp(event: PointerEvent<HTMLElement>) {
      const current = drag.current;
      if (!current || current.pointerId !== event.pointerId) return;
      drag.current = null;
      const elapsed = Math.max(1, event.timeStamp - current.startAt);
      const closes =
        current.offset >= CLOSE_DISTANCE_PX ||
        (current.offset > 40 && current.offset / elapsed >= CLOSE_VELOCITY);
      if (closes) {
        // The sheet stays where the finger left it until it is gone, so it does not jump back before closing.
        onClose();
      } else {
        apply(0, true);
      }
    },
    onPointerCancel() {
      drag.current = null;
      apply(0, true);
    },
  };
}
