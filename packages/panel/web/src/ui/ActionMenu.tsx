import { type KeyboardEvent, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { TOAST_ROOM_VARIABLE } from "./toast-room.js";

/** The nearest ancestor that scrolls (the sidebar, the work area), or null when the page itself does. */
function scrollParent(element: HTMLElement | null): HTMLElement | null {
  for (let node = element?.parentElement ?? null; node; node = node.parentElement) {
    const overflowY = getComputedStyle(node).overflowY;
    if (overflowY === "auto" || overflowY === "scroll") return node;
  }
  return null;
}

export interface MenuItem {
  id: string;
  label: string;
  onSelect: () => void;
  disabled?: boolean;
}

interface Props {
  /** Names the button and the menu for screen readers, for example "Ações de Reforma da cozinha". */
  label: string;
  items: readonly MenuItem[];
}

/**
 * A button that opens a short menu of actions. Enter, Space or the down arrow opens it on the first item; the
 * arrows, Home and End move; Escape closes and gives the focus back to the button; Tab or a click outside closes it.
 */
export function ActionMenu({ label, items }: Props) {
  const [open, setOpen] = useState(false);
  const [openUp, setOpenUp] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menuId = useId();

  // At the end of a scrolling list the menu would be cut off or need a scroll: it opens upward when it does not fit.
  useLayoutEffect(() => {
    if (!open) {
      setOpenUp(false);
      return;
    }
    const menu = root.current?.querySelector<HTMLElement>('[role="menu"]');
    const trigger = button.current;
    if (!menu || !trigger) return;
    const boundary = scrollParent(root.current)?.getBoundingClientRect();
    // The notices at the bottom of the screen cover part of it: the menu must fit above them.
    const noticeRoom =
      Number.parseFloat(document.documentElement.style.getPropertyValue(TOAST_ROOM_VARIABLE)) || 0;
    const limitBottom = Math.min(
      boundary?.bottom ?? Number.POSITIVE_INFINITY,
      window.innerHeight - noticeRoom,
    );
    const limitTop = Math.max(boundary?.top ?? 0, 0);
    const height = menu.getBoundingClientRect().height;
    const below = limitBottom - trigger.getBoundingClientRect().bottom;
    const above = trigger.getBoundingClientRect().top - limitTop;
    setOpenUp(height > below && above > below);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    root.current?.querySelector<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])')?.focus();
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  function enabledItems(): HTMLElement[] {
    return [
      ...(root.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])') ?? []),
    ];
  }

  function close(returnFocus: boolean) {
    setOpen(false);
    if (returnFocus) button.current?.focus();
  }

  function onMenuKeyDown(event: KeyboardEvent) {
    const entries = enabledItems();
    const index = entries.indexOf(document.activeElement as HTMLElement);
    const move = (to: number) => {
      event.preventDefault();
      entries[(to + entries.length) % entries.length]?.focus();
    };
    if (event.key === "ArrowDown") move(index + 1);
    else if (event.key === "ArrowUp") move(index - 1);
    else if (event.key === "Home") move(0);
    else if (event.key === "End") move(entries.length - 1);
    else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    } else if (event.key === "Tab") close(false);
  }

  return (
    <div className="action-menu" ref={root}>
      <button
        ref={button}
        type="button"
        className="btn btn-quiet menu-button"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((value) => !value)}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" && !open) {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        <span aria-hidden="true">⋯</span>
      </button>
      {open ? (
        <div
          id={menuId}
          className="menu"
          data-placement={openUp ? "up" : "down"}
          role="menu"
          aria-label={label}
          onKeyDown={onMenuKeyDown}
        >
          {items.map((item) => (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              className="menu-item"
              tabIndex={-1}
              aria-disabled={item.disabled === true ? true : undefined}
              onClick={() => {
                if (item.disabled) return;
                // Close first and return the focus to the button, so a window opened by the item remembers it.
                close(true);
                item.onSelect();
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
