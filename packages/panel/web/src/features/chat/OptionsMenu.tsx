import { type KeyboardEvent, type RefObject, useEffect, useId, useRef } from "react";
import { t } from "../../i18n/pt-BR.js";
import { Dialog } from "../../ui/Dialog.js";
import { MessageAction } from "./message-actions.js";

const LABELS: Record<MessageAction, string> = {
  [MessageAction.Reply]: t.chat.options.reply,
  [MessageAction.CopyText]: t.chat.options.copyText,
  [MessageAction.CopyMarkdown]: t.chat.options.copyMarkdown,
  [MessageAction.Download]: t.chat.options.download,
  [MessageAction.Pin]: t.chat.options.pin,
  [MessageAction.Unpin]: t.chat.options.unpin,
  [MessageAction.Flags]: t.chat.options.flags,
  [MessageAction.ViewSubject]: t.chat.options.viewSubject,
};

interface MenuProps {
  actions: readonly MessageAction[];
  /** The element that holds the arrow and the menu: a press outside it closes the menu. */
  anchor: RefObject<HTMLElement | null>;
  onSelect: (action: MessageAction) => void;
  /** `returnFocus` is true when the owner closed it with the keyboard. */
  onClose: (returnFocus: boolean) => void;
}

/**
 * The options of a message as a menu beside it, for a mouse and a keyboard. The arrows, Home and End move, Enter or
 * Space picks, Escape closes and gives the focus back to the message, Tab or a press outside closes.
 */
export function OptionsMenu({ actions, anchor, onSelect, onClose }: MenuProps) {
  const menu = useRef<HTMLDivElement>(null);
  const id = useId();
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    menu.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !anchor.current?.contains(event.target)) closeRef.current(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [anchor]);

  function onKeyDown(event: KeyboardEvent) {
    const entries = [...(menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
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
      // The chat's own Escape closes the whole chat: this one only closes the menu.
      event.preventDefault();
      event.stopPropagation();
      onClose(true);
    } else if (event.key === "Tab") onClose(false);
  }

  return (
    <div
      id={id}
      ref={menu}
      className="menu chat-options-menu"
      role="menu"
      aria-label={t.chat.options.label}
      onKeyDown={onKeyDown}
    >
      {actions.map((action) => (
        <button
          key={action}
          type="button"
          role="menuitem"
          className="menu-item"
          tabIndex={-1}
          onClick={() => onSelect(action)}
        >
          {LABELS[action]}
        </button>
      ))}
    </div>
  );
}

/** The same options as a sheet at the foot of the screen: what a long press opens on a phone. */
export function OptionsSheet({
  actions,
  onSelect,
  onClose,
}: {
  actions: readonly MessageAction[];
  onSelect: (action: MessageAction) => void;
  onClose: () => void;
}) {
  return (
    <Dialog title={t.chat.options.sheetTitle} variant="bottom" onClose={onClose}>
      <div className="chat-options-sheet" role="menu" aria-label={t.chat.options.label}>
        {actions.map((action) => (
          <button
            key={action}
            type="button"
            role="menuitem"
            className="btn chat-options-item"
            onClick={() => onSelect(action)}
          >
            {LABELS[action]}
          </button>
        ))}
      </div>
      <div className="dialog-actions">
        <button type="button" className="btn" onClick={onClose}>
          {t.chat.options.close}
        </button>
      </div>
    </Dialog>
  );
}
