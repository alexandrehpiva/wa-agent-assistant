import type { ChatCommand } from "@wa-agent/contracts";
import { t } from "../../i18n/pt-BR.js";

export type CommandListStatus = "loading" | "error" | "ready";

/** Id of an option, for `aria-activedescendant` on the message box that drives the list. */
export const commandOptionId = (listId: string, index: number): string => `${listId}-command-${index}`;

interface Props {
  id: string;
  options: readonly ChatCommand[];
  active: number;
  status: CommandListStatus;
  onActivate: (index: number) => void;
  onPick: (command: ChatCommand) => void;
}

/**
 * The commands the assistant understands, offered while the message starts with `/`. An ARIA listbox: the focus stays
 * in the message box, which points at the current option with `aria-activedescendant`.
 */
export function CommandList({ id, options, active, status, onActivate, onPick }: Props) {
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
      <div className="pending-list" id={id} role="listbox" aria-label={t.chat.commandsLabel}>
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
            <span className="chat-command-name">{`/${command.name}`}</span>
            <span className="chat-command-description">{command.description}</span>
          </div>
        ))}
      </div>
      <p className="sr-only" role="status">
        {t.chat.commandsFound(options.length)}
      </p>
    </>
  );
}
