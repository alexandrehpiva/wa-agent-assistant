import { useCallback, useEffect, useRef, useState } from "react";
import { t } from "../i18n/pt-BR.js";

type Edge = "sidebar" | "chat";

const LIMITS: Record<
  Edge,
  { min: number; max: number; fallback: number; cssVar: string; storageKey: string }
> = {
  sidebar: { min: 240, max: 640, fallback: 340, cssVar: "--sidebar-w", storageKey: "wa-panel-width-sidebar" },
  chat: { min: 320, max: 900, fallback: 420, cssVar: "--chat-w", storageKey: "wa-panel-width-chat" },
};
const KEY_STEP = 16;
const KEY_STEP_LARGE = 64;

const clamp = (edge: Edge, width: number): number => {
  const { min, max } = LIMITS[edge];
  // Never let a side take more than the screen leaves for the middle area.
  const room = typeof window === "undefined" ? max : Math.max(min, window.innerWidth - 420);
  return Math.round(Math.min(Math.max(width, min), Math.min(max, room)));
};

function readStored(edge: Edge): number {
  try {
    const raw = Number(localStorage.getItem(LIMITS[edge].storageKey));
    return Number.isFinite(raw) && raw > 0 ? clamp(edge, raw) : LIMITS[edge].fallback;
  } catch {
    return LIMITS[edge].fallback;
  }
}

function apply(edge: Edge, width: number): void {
  document.documentElement.style.setProperty(LIMITS[edge].cssVar, `${width}px`);
}

/** Puts the saved widths in place as soon as the panel opens, so the first paint already has them. */
export function restoreWidths(): void {
  for (const edge of ["sidebar", "chat"] as const) apply(edge, readStored(edge));
}

/**
 * A draggable edge between a side column and the middle. The side stays where the owner left it (it is saved in
 * this browser), works with a finger or a mouse, and with the arrow keys; Home puts it back to the default.
 */
export function ResizeHandle({ edge }: { edge: Edge }) {
  const [width, setWidth] = useState(() => readStored(edge));
  const dragging = useRef<{ startX: number; startWidth: number } | null>(null);
  const [active, setActive] = useState(false);

  const commit = useCallback(
    (next: number) => {
      const value = clamp(edge, next);
      setWidth(value);
      apply(edge, value);
      try {
        localStorage.setItem(LIMITS[edge].storageKey, String(value));
      } catch {
        // Not saving is fine: the width still holds until the page is reloaded.
      }
    },
    [edge],
  );

  useEffect(() => apply(edge, width), [edge, width]);

  // A narrower window can no longer hold the saved width: keep it inside what the screen leaves.
  useEffect(() => {
    const onResize = () => commit(width);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [commit, width]);

  // The sidebar grows to the right of its edge; the chat grows to the left of its own.
  const direction = edge === "sidebar" ? 1 : -1;
  const { min, max } = LIMITS[edge];

  return (
    // biome-ignore lint/a11y/useSemanticElements: a focusable, draggable separator is the ARIA window-splitter pattern; <hr> cannot take focus or drag
    <div
      className="resize-handle"
      data-edge={edge}
      data-active={active ? "true" : undefined}
      role="separator"
      aria-orientation="vertical"
      aria-label={edge === "sidebar" ? t.layout.resizeSidebar : t.layout.resizeChat}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={width}
      tabIndex={0}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        dragging.current = { startX: event.clientX, startWidth: width };
        setActive(true);
      }}
      onPointerMove={(event) => {
        const drag = dragging.current;
        if (drag === null) return;
        commit(drag.startWidth + (event.clientX - drag.startX) * direction);
      }}
      onPointerUp={() => {
        dragging.current = null;
        setActive(false);
      }}
      onPointerCancel={() => {
        dragging.current = null;
        setActive(false);
      }}
      onDoubleClick={() => commit(LIMITS[edge].fallback)}
      onKeyDown={(event) => {
        const step = event.shiftKey ? KEY_STEP_LARGE : KEY_STEP;
        if (event.key === "ArrowRight") commit(width + step * direction);
        else if (event.key === "ArrowLeft") commit(width - step * direction);
        else if (event.key === "Home") commit(LIMITS[edge].fallback);
        else return;
        event.preventDefault();
      }}
    />
  );
}
