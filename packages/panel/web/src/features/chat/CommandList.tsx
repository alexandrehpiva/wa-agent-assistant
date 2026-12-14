import type { ChatCommand } from "@wa-agent/contracts";
import { useEffect, useRef } from "react";
import { t } from "../../i18n/pt-BR.js";

export type CommandListStatus = "loading" | "error" | "ready";

/** Id of an option, for `aria-activedescendant` on the message box that drives the list. */
export const commandOptionId = (listId: string, index: number): string => `${listId}-command-${index}`;

interface Props {
  id: string;
  options: readonly ChatCommand[];
  active: number;
  /** What follows the `/`, highlighted in the names. */
  term?: string;
  status: CommandListStatus;
  onActivate: (index: number) => void;
  onPick: (command: ChatCommand) => void;
}

/**
 * The commands the assistant understands, offered while the message starts with `/`. An ARIA listbox: the focus stays
 * in the message box, which points at the current option with `aria-activedescendant`.
 */
export function CommandList({ id, options, active, term = "", status, onActivate, onPick }: Props) {
  const list = useRef<HTMLDivElement>(null);
  // The option reached with the arrow keys stays in view inside the scrolling list.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the active option and the list are what move the view
  useEffect(() => {
    list.current?.querySelector<HTMLElement>('[data-active="true"]')?.scrollIntoView?.({ block: "nearest" });
  }, [active, options]);
  if (status === "loading") {
    return (
      <p className="pending-list-note" role="status">
        {t.chat.commandsLoading}
      </p>
    );
  }
  if (status === "error") {
    return (
      <p className="pending-list-note" role="alert">
        {t.chat.commandsError}
      </p>
    );
  }
  if (options.length === 0) {
    return (
      <p className="pending-list-note" role="status">
        {t.chat.commandsEmpty}
      </p>
    );
  }
  return (
    <>
      <div
        className="pending-list chat-command-list"
        ref={list}
        id={id}
        role="listbox"
        aria-label={t.chat.commandsLabel}
      >
        {options.map((command, index) => (
          <div
            key={command.name}
            id={commandOptionId(id, index)}
            role="option"
            tabIndex={-1}
            aria-selected={index === active}
            className="pending-option chat-command"
            data-active={index === active}
            // Keeps the focus in the message box: choosing with the pointer must not blur it.
            onMouseDown={(event) => event.preventDefault()}
            onMouseMove={() => (index === active ? undefined : onActivate(index))}
            onClick={() => onPick(command)}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                onPick(command);
              }
            }}
          >
            <span className="chat-command-name">
              <span aria-hidden="true">/</span>
              <Highlighted text={command.name} term={term} />
            </span>
            <span className="chat-command-description">{command.description}</span>
            {command.kind === "skill" && command.origin ? (
              <span className="chat-command-origin">{`(${command.origin})`}</span>
            ) : null}
          </div>
        ))}
      </div>
      <p className="sr-only" role="status">
        {t.chat.commandsFound(options.length)}
      </p>
    </>
  );
}

/** The text with the first occurrence of the term (accents and case aside) in bold. */
function Highlighted({ text, term }: { text: string; term: string }) {
  const at = term === "" ? -1 : text.toLowerCase().indexOf(term.toLowerCase());
  if (at < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <strong className="chat-command-match">{text.slice(at, at + term.length)}</strong>
      {text.slice(at + term.length)}
    </>
  );
}
