import { t } from "../../i18n/pt-BR.js";
import type { PendingChoice } from "./pending-choices.js";

export type PendingListStatus = "loading" | "error" | "ready";

interface Props {
  /** Id of the list; the field that drives it points to it with `aria-controls`. */
  id: string;
  /** Options to show, already filtered and kept together by subject. */
  options: readonly PendingChoice[];
  /** How many matched before the display limit, to say when some are left out. */
  total: number;
  /** Index of the option the keyboard is on (`-1` for none). */
  active: number;
  status: PendingListStatus;
  /** Whether the owner has typed something to filter by (changes what an empty list says). */
  filtered: boolean;
  /** Whether the items come from several subjects: each subject then gets a heading row. */
  showSubjects: boolean;
  onActivate: (index: number) => void;
  onPick: (choice: PendingChoice) => void;
}

function subjectLabelOf(choice: PendingChoice): string {
  if (choice.subjectId === null) return t.composer.pendingNoSubject;
  return choice.subjectTitle ?? t.composer.pendingOtherSubject;
}

/** Id of an option, for `aria-activedescendant` on the field that drives the list. */
export const pendingOptionId = (listId: string, index: number): string => `${listId}-option-${index}`;

/**
 * The list of open pending items as an ARIA listbox. The focus stays in the field that drives it (the search box or the
 * message box): the field points at the current option with `aria-activedescendant`, so the list takes no focus itself.
 * Options are at least 44 px tall. When the items come from several subjects, each subject is a heading row.
 */
export function PendingList({
  id,
  options,
  total,
  active,
  status,
  filtered,
  showSubjects,
  onActivate,
  onPick,
}: Props) {
  if (status === "loading")
    return (
      <p className="pending-list-note" role="status">
        {t.composer.pendingLoading}
      </p>
    );
  if (status === "error")
    return (
      <p className="pending-list-note" role="alert">
        {t.composer.pendingLoadError}
      </p>
    );
  if (options.length === 0) {
    return (
      <p className="pending-list-note" role="status">
        {filtered ? t.composer.pendingNoMatch : t.composer.pendingEmpty}
      </p>
    );
  }
  return (
    <>
      <div className="pending-list" id={id} role="listbox" aria-label={t.composer.pendingListLabel}>
        {options.map((choice, index) => {
          const previous = options[index - 1];
          const startsGroup = index === 0 || previous?.subjectId !== choice.subjectId;
          const heading = subjectLabelOf(choice);
          return (
            <div key={choice.eventId} role="presentation" className="pending-item">
              {showSubjects && startsGroup ? (
                <span className="pending-group" aria-hidden="true">
                  {heading}
                </span>
              ) : null}
              <div
                id={pendingOptionId(id, index)}
                role="option"
                tabIndex={-1}
                aria-selected={index === active}
                className="pending-option"
                data-active={index === active}
                // Keeps the focus in the field: choosing with the pointer must not blur it.
                onMouseDown={(event) => event.preventDefault()}
                onMouseMove={() => (index === active ? undefined : onActivate(index))}
                onClick={() => onPick(choice)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    onPick(choice);
                  }
                }}
              >
                <span className="pending-option-title">{choice.title}</span>
                {showSubjects ? <span className="sr-only">{heading}</span> : null}
              </div>
            </div>
          );
        })}
      </div>
      {total > options.length ? (
        <p className="pending-list-note">{t.composer.pendingMore(options.length, total)}</p>
      ) : null}
      <p className="sr-only" role="status">
        {t.composer.pendingFound(total)}
      </p>
    </>
  );
}
