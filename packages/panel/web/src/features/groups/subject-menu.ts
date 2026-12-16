import type { Subject } from "../../api/types.js";
import { t } from "../../i18n/pt-BR.js";
import type { MenuItem } from "../../ui/ActionMenu.js";
import type { OrganizeRequest } from "./requests.js";
import type { Organize } from "./use-organize.js";

const menu = t.organization.subjectMenu;

/** The actions of one subject (shared by its row in the list and its header). */
export function subjectMenuItems(
  subject: Subject,
  organize: Organize,
  open: (request: OrganizeRequest) => void,
): MenuItem[] {
  // Only a live subject (open or closed) can be merged into another; a tombstone or an archived one cannot.
  const live = subject.state === "open" || subject.state === "closed";
  return [
    { id: "move", label: menu.move, onSelect: () => open({ kind: "move", subjects: [subject] }) },
    { id: "edit", label: menu.edit, onSelect: () => open({ kind: "edit-subject", subject }) },
    {
      id: "lock",
      label: subject.locked ? menu.unlock : menu.lock,
      onSelect: () => void organize.setSubjectLocked(subject, !subject.locked).then(organize.report),
    },
    {
      id: "state",
      label: subject.state === "open" ? menu.close : menu.reopen,
      onSelect: () =>
        void organize
          .setSubjectState(subject, subject.state === "open" ? "closed" : "open")
          .then(organize.report),
    },
    ...(live ? [{ id: "merge", label: menu.merge, onSelect: () => open({ kind: "merge", subject }) }] : []),
    { id: "history", label: menu.history, onSelect: () => open({ kind: "subject-history", subject }) },
  ];
}
