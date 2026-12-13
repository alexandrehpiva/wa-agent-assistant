import { type KeyboardEvent, type ReactNode, useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";

interface Props {
  title: string;
  onClose: () => void;
  /** `sheet` fills a phone and sits as a drawer on a wide screen; `bottom` is a short sheet at the foot of the screen. */
  variant?: "window" | "sheet" | "bottom";
  children: ReactNode;
}

export const FOCUSABLE =
  'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

/**
 * A modal window: it takes the focus when it opens (the element marked `data-autofocus`, else the first control),
 * keeps Tab inside, closes on Escape or on a click on the backdrop, and gives the focus back to where it came from.
 */
export function Dialog({ title, onClose, variant = "window", children }: Props) {
  const titleId = useId();
  const box = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  const pressedHere = useRef(false);
  closeRef.current = onClose;

  useEffect(() => {
    const origin = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const first =
      box.current?.querySelector<HTMLElement>("[data-autofocus]") ??
      box.current?.querySelector<HTMLElement>(FOCUSABLE);
    (first ?? box.current)?.focus();
    // On the document, so Escape works even if the focus was lost to the page behind.
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") closeRef.current();
    };
    document.addEventListener("keydown", onEscape);
    return () => {
      document.removeEventListener("keydown", onEscape);
      if (origin?.isConnected) origin.focus();
    };
  }, []);

  function onKeyDown(event: KeyboardEvent) {
    if (event.key !== "Tab" || !box.current) return;
    const controls = [...box.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
    const first = controls[0];
    const last = controls.at(-1);
    if (!first || !last) return;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  return createPortal(
    <div className="dialog-backdrop" data-variant={variant}>
      {/* The scrim is a button no one tabs to: a pointer click outside the window closes it, the keyboard uses Escape. */}
      <button
        type="button"
        className="dialog-scrim"
        tabIndex={-1}
        aria-hidden="true"
        onPointerDown={() => {
          pressedHere.current = true;
        }}
        onClick={(event) => {
          // A press that began elsewhere (a long press that opened this window, the finger then lifted over the
          // scrim) is not a tap on the scrim. A click with no pointer behind it (detail 0) is not that press either.
          if (event.detail === 0 || pressedHere.current) closeRef.current();
          pressedHere.current = false;
        }}
      />
      <div
        ref={box}
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        <h2 id={titleId} className="dialog-title">
          {title}
        </h2>
        {children}
      </div>
    </div>,
    document.body,
  );
}
