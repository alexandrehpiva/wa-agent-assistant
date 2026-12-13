import type { GroupView, Subject } from "../../api/types.js";
import { FolderSection } from "./FolderSection.js";
import type { OrganizeRequest } from "./requests.js";
import { SubjectItem } from "./SubjectItem.js";
import { buildSections } from "./sections.js";
import { useCollapsedFolders } from "./use-collapsed.js";
import type { Organize } from "./use-organize.js";

interface Props {
  subjects: readonly Subject[];
  filter: "open" | "closed";
  activeGroups: readonly GroupView[];
  archivedGroups: readonly GroupView[];
  selectedId: string | null;
  selecting: boolean;
  checkedIds: ReadonlySet<string>;
  onCheck: (subject: Subject) => void;
  organize: Organize;
  open: (request: OrganizeRequest) => void;
}

/** The subject list in folders (collapsible, with counts), then the subjects outside any folder. */
export function SubjectsByFolder({
  subjects,
  filter,
  activeGroups,
  archivedGroups,
  selectedId,
  ...rest
}: Props) {
  const { isCollapsed, toggle } = useCollapsedFolders();
  const { sections, flat } = buildSections({ subjects, activeGroups, archivedGroups, filter });

  if (flat) {
    const [only] = sections;
    return (
      <ul className="rows">
        {(only?.subjects ?? []).map((subject) => (
          <SubjectItem
            key={subject.id}
            subject={subject}
            selected={subject.id === selectedId}
            selecting={rest.selecting}
            checked={rest.checkedIds.has(subject.id)}
            onCheck={rest.onCheck}
            organize={rest.organize}
            open={rest.open}
          />
        ))}
      </ul>
    );
  }

  return (
    <div className="folders">
      {sections.map((section) => (
        <FolderSection
          key={section.key}
          group={section.group}
          subjects={section.subjects}
          siblings={activeGroups}
          collapsed={isCollapsed(section.key)}
          onToggle={toggle}
          selectedId={selectedId}
          selecting={rest.selecting}
          checkedIds={rest.checkedIds}
          onCheck={rest.onCheck}
          organize={rest.organize}
          open={rest.open}
        />
      ))}
    </div>
  );
}
