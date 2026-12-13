import type { GroupView } from "../../api/types.js";
import { t } from "../../i18n/pt-BR.js";
import type { MenuItem } from "../../ui/ActionMenu.js";
import type { OrganizeRequest } from "./requests.js";
import type { Organize } from "./use-organize.js";

const menu = t.organization.folderMenu;

/** The actions of one folder. `siblings` are the active folders in list order, for reordering. */
export function folderMenuItems(
  group: GroupView,
  siblings: readonly GroupView[],
  organize: Organize,
  open: (request: OrganizeRequest) => void,
): MenuItem[] {
  const archived = group.state === "archived";
  const index = siblings.findIndex((candidate) => candidate.id === group.id);
  const items: MenuItem[] = [
    { id: "edit", label: menu.edit, onSelect: () => open({ kind: "folder-form", group }) },
  ];
  if (!archived) {
    items.push(
      {
        id: "up",
        label: menu.moveUp,
        disabled: index <= 0,
        onSelect: () => void organize.reorderFolder(siblings, group, "up").then(organize.report),
      },
      {
        id: "down",
        label: menu.moveDown,
        disabled: index < 0 || index >= siblings.length - 1,
        onSelect: () => void organize.reorderFolder(siblings, group, "down").then(organize.report),
      },
    );
  }
  items.push({
    id: "lock",
    label: group.locked ? menu.unlock : menu.lock,
    onSelect: () => void organize.setFolderLocked(group, !group.locked).then(organize.report),
  });
  items.push(
    archived
      ? {
          id: "archive",
          label: menu.reactivate,
          onSelect: () => void organize.setFolderArchived(group, false).then(organize.report),
        }
      : { id: "archive", label: menu.archive, onSelect: () => open({ kind: "archive-folder", group }) },
  );
  items.push({ id: "history", label: menu.history, onSelect: () => open({ kind: "folder-history", group }) });
  return items;
}
