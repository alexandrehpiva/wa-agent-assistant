import { useId } from "react";
import type { GroupView, Subject } from "../../api/types.js";
import { t } from "../../i18n/pt-BR.js";
import { ActionMenu } from "../../ui/ActionMenu.js";
import { folderMenuItems } from "./folder-menu.js";
import type { OrganizeRequest } from "./requests.js";
import { SubjectItem } from "./SubjectItem.js";
import { OUTSIDE_KEY } from "./sections.js";
import type { Organize } from "./use-organize.js";

const words = t.organization.list;

interface Props {
  /** The folder, or `null` for the subjects outside any folder. */
  group: GroupView | null;
  subjects: readonly Subject[];
  /** The active folders in list order, for reordering. */
  siblings: readonly GroupView[];
  collapsed: boolean;
  onToggle: (key: string) => void;
  selectedId: string | null;
  selecting: boolean;
  checkedIds: ReadonlySet<string>;
  onCheck: (subject: Subject) => void;
  organize: Organize;
  open: (request: OrganizeRequest) => void;
}

/** One folder of the list (or "Fora de pasta"): a collapsible heading with its count and menu, then its subjects. */
export function FolderSection({
  group,
  subjects,
  siblings,
  collapsed,
  onToggle,
  selectedId,
  selecting,
  checkedIds,
  onCheck,
  organize,
  open,
}: Props) {
  const listId = useId();
  const key = group?.id ?? OUTSIDE_KEY;
  const title = group?.title ?? words.outside;
  return (
    <section className="folder" data-color={group?.color} data-archived={group?.state === "archived"}>
      <header className="folder-head">
        <h3 className="folder-title">
          <button
            type="button"
            className="folder-toggle"
            aria-expanded={!collapsed}
            aria-controls={listId}
            aria-label={`${title}, ${words.subjectCount(subjects.length)}`}
            onClick={() => onToggle(key)}
          >
            <span className="folder-chevron" aria-hidden="true" />
            {group ? <span className="folder-dot" aria-hidden="true" /> : null}
            <span className="folder-name">{title}</span>
            <span className="folder-count" aria-hidden="true">
              {subjects.length}
            </span>
          </button>
        </h3>
        {group?.locked ? <span className="badge">{words.folderLockedBadge}</span> : null}
        {group?.state === "archived" ? <span className="badge">{words.archivedBadge}</span> : null}
        {group ? (
          <ActionMenu
            label={words.folderActions(group.title)}
            items={folderMenuItems(group, siblings, organize, open)}
          />
        ) : null}
      </header>
      {group?.description && !collapsed ? <p className="folder-description">{group.description}</p> : null}
      <div id={listId} hidden={collapsed}>
        {collapsed ? null : subjects.length === 0 ? (
          <p className="empty">{words.emptyFolder}</p>
        ) : (
          <ul className="rows">
            {subjects.map((subject) => (
              <SubjectItem
                key={subject.id}
                subject={subject}
                selected={subject.id === selectedId}
                selecting={selecting}
                checked={checkedIds.has(subject.id)}
                onCheck={onCheck}
                organize={organize}
                open={open}
              />
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
