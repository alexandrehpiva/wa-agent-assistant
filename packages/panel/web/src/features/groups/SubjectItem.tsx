import type { Subject } from "../../api/types.js";
import { t } from "../../i18n/pt-BR.js";
import { ActionMenu } from "../../ui/ActionMenu.js";
import { SubjectRow } from "../subjects/SubjectRow.js";
import type { OrganizeRequest } from "./requests.js";
import { subjectMenuItems } from "./subject-menu.js";
import type { Organize } from "./use-organize.js";

interface Props {
  subject: Subject;
  selected: boolean;
  selecting: boolean;
  checked: boolean;
  onCheck: (subject: Subject) => void;
  organize: Organize;
  open: (request: OrganizeRequest) => void;
}

/** A subject of the list: the link, a checkbox while selecting, and the menu of its actions. */
export function SubjectItem({ subject, selected, selecting, checked, onCheck, organize, open }: Props) {
  return (
    <li className="subject-item" data-checked={checked}>
      {selecting ? (
        <input
          type="checkbox"
          className="row-check"
          aria-label={t.organization.list.selectSubject(subject.title)}
          checked={checked}
          onChange={() => onCheck(subject)}
        />
      ) : null}
      <SubjectRow subject={subject} selected={selected} />
      <ActionMenu
        label={t.organization.list.subjectActions(subject.title)}
        items={subjectMenuItems(subject, organize, open)}
      />
    </li>
  );
}
