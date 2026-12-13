import { type RefObject, useLayoutEffect } from "react";

/** Name of the CSS variable that holds the height the notices cover at the bottom of the screen. */
export const TOAST_ROOM_VARIABLE = "--toast-room";
/** The distance of the notices from the bottom edge (the same value as `bottom` of `.toast-region`). */
const TOAST_MARGIN_PX = 16;

/**
 * Publishes how much of the bottom of the screen the notices cover, so a window or a list can keep its last controls
 * above them: without it three notices hide the buttons at the end of a window until they go away.
 */
export function useToastRoom(region: RefObject<HTMLDivElement | null>, count: number) {
  useLayoutEffect(() => {
    const element = region.current;
    const root = document.documentElement;
    if (!element || count === 0) {
      root.style.setProperty(TOAST_ROOM_VARIABLE, "0px");
      return;
    }
    const update = () =>
      root.style.setProperty(TOAST_ROOM_VARIABLE, `${element.offsetHeight + TOAST_MARGIN_PX}px`);
    update();
    if (typeof ResizeObserver === "undefined")
      return () => root.style.setProperty(TOAST_ROOM_VARIABLE, "0px");
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => {
      observer.disconnect();
      root.style.setProperty(TOAST_ROOM_VARIABLE, "0px");
    };
  }, [region, count]);
}
