import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { t } from "../../i18n/pt-BR.js";
import { HashIcon } from "../chat/icons.js";
import { PendingList, pendingOptionId } from "./PendingList.js";
import {
  filterChoices,
  groupBySubject,
  PENDING_CHOICE_LIMIT,
  type PendingChoice,
} from "./pending-choices.js";
import { useActiveOption } from "./use-active-option.js";

interface Props {
  /** The open pending items on offer, from `usePendingChoices`. */
  source: { choices: readonly PendingChoice[]; loading: boolean; error: boolean };
  /** Event ids already chosen; they are not offered again. */
  chosen: ReadonlySet<string>;
  /** Whether the choices come from several subjects (the list then groups them under the subject). */
  showSubjects: boolean;
  /** Turned off while the message is sending or when no more can be added. */
  disabled: boolean;
  onPick: (choice: PendingChoice) => void;
  /** Told when the list opens or closes, so the data is fetched only once it is wanted. */
  onOpenChange?: (open: boolean) => void;
  /** Shows an icon instead of the word (the name stays for screen readers and as a tooltip). */
  iconOnly?: boolean;
}

/**
 * The "Pendência" button and the list it opens: a search field (an ARIA combobox) over a listbox of the open pending
 * items. Type to filter, Up and Down to move, Enter to choose, Escape to close; the focus goes back to the button.
 * The focus stays in the search field while the list is open, so a screen reader hears each option as it is reached.
 */
export function PendingPicker({
  source,
  chosen,
  showSubjects,
  disabled,
  onPick,
  onOpenChange,
  iconOnly = false,
}: Props) {
  const [open, setOpen] = useState(false);
  const [term, setTerm] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const listId = useId();

  const matches = groupBySubject(filterChoices(source.choices, term, chosen));
  const shown = matches.slice(0, PENDING_CHOICE_LIMIT);
  const nav = useActiveOption(shown.length);
  const status = source.loading ? "loading" : source.error ? "error" : "ready";

  useEffect(() => {
    if (open) search.current?.focus();
    onOpenChange?.(open);
  }, [open, onOpenChange]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  function close(returnFocus: boolean) {
    setOpen(false);
    setTerm("");
    nav.reset();
    if (returnFocus) button.current?.focus();
  }

  function pick(choice: PendingChoice) {
    onPick(choice);
    close(true);
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      close(true);
    } else if (event.key === "Enter") {
      event.preventDefault();
      const choice = shown[nav.active];
      if (choice) pick(choice);
    } else if (nav.handle(event.key)) {
      event.preventDefault();
    }
  }

  return (
    <div className="pending-picker" ref={root}>
      <button
        type="button"
        ref={button}
        className={iconOnly ? "btn btn-quiet chat-icon-button" : "btn pending-picker-button"}
        aria-label={iconOnly ? t.composer.pendingButton : undefined}
        title={iconOnly ? t.composer.pendingButton : undefined}
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => {
          if (open) close(false);
          else {
            setTerm("");
            nav.reset();
            setOpen(true);
          }
        }}
      >
        {iconOnly ? <HashIcon /> : t.composer.pendingButton}
      </button>
      {open ? (
        <div className="pending-pop">
          <input
            ref={search}
            type="text"
            className="input pending-search"
            role="combobox"
            aria-label={t.composer.pendingSearchLabel}
            placeholder={t.composer.pendingSearchLabel}
            aria-autocomplete="list"
            aria-expanded={shown.length > 0}
            aria-controls={shown.length > 0 ? listId : undefined}
            aria-activedescendant={
              shown.length > 0 && nav.active >= 0 ? pendingOptionId(listId, nav.active) : undefined
            }
            value={term}
            onChange={(event) => {
              setTerm(event.target.value);
              nav.reset();
            }}
            onKeyDown={onKeyDown}
          />
          <PendingList
            id={listId}
            options={shown}
            total={matches.length}
            active={nav.active}
            status={status}
            filtered={term.trim() !== ""}
            showSubjects={showSubjects}
            onActivate={nav.setActive}
            onPick={pick}
          />
        </div>
      ) : null}
    </div>
  );
}
