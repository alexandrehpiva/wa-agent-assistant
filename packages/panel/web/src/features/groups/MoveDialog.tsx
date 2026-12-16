import { PANEL_LIMITS } from "@wa-agent/contracts";
import { type FormEvent, useState } from "react";
import type { Subject } from "../../api/types.js";
import { t } from "../../i18n/pt-BR.js";
import { Dialog } from "../../ui/Dialog.js";
import { InfoNotice } from "../../ui/InfoNotice.js";
import { ErrorNotice } from "../../ui/Notice.js";
import { useGroups } from "./use-groups.js";
import { type MoveTarget, touchesLocked, useOrganize } from "./use-organize.js";

const text = t.organization.move;

interface Props {
  subjects: readonly Subject[];
  /** Called once the subjects were moved, before the window closes (the list clears its selection here). */
  onMoved?: () => void;
  onClose: () => void;
}

/** "Mover para a pasta": the active folders, "Fora de pasta" and a new folder created on the spot. */
export function MoveDialog({ subjects, onMoved, onClose }: Props) {
  const organize = useOrganize();
  const { data: groups } = useGroups("active");
  const [title, setTitle] = useState("");
  const [error, setError] = useState<string | null>(null);

  const [only] = subjects;
  const currentGroupId = subjects.length === 1 && only ? only.groupId : undefined;
  const heading = subjects.length === 1 && only ? text.one(only.title) : text.many(subjects.length);

  async function moveTo(target: MoveTarget) {
    setError(null);
    const to =
      target.kind === "folder" ? (groups?.find((group) => group.id === target.groupId) ?? null) : null;
    const result = await organize.moveSubjects(subjects, target, {
      from: subjects.map((subject) => groups?.find((group) => group.id === subject.groupId)),
      to,
    });
    if (result.ok) {
      onMoved?.();
      onClose();
    } else {
      setError(result.message);
    }
  }

  function submitNew(event: FormEvent) {
    event.preventDefault();
    const name = title.trim();
    if (name !== "") void moveTo({ kind: "new-folder", title: name });
  }

  return (
    <Dialog title={text.title} onClose={onClose}>
      <p className="dialog-lead">{heading}</p>
      {touchesLocked(...subjects) ? <InfoNotice>{t.organization.lockedNotice.subject}</InfoNotice> : null}
      <section aria-label={text.choices}>
        <ul className="choice-list">
          <li>
            <button
              type="button"
              className="choice"
              // Choosing where it already is would only answer "nothing changed": the choice is marked "Atual" and rests.
              disabled={organize.busy || currentGroupId === null}
              onClick={() => void moveTo({ kind: "folder", groupId: null })}
            >
              <span className="choice-name">{t.organization.list.outside}</span>
              {currentGroupId === null ? <span className="badge">{text.current}</span> : null}
            </button>
          </li>
          {(groups ?? []).map((group) => (
            <li key={group.id}>
              <button
                type="button"
                className="choice"
                data-color={group.color}
                disabled={organize.busy || currentGroupId === group.id}
                onClick={() => void moveTo({ kind: "folder", groupId: group.id })}
              >
                <span className="folder-dot" aria-hidden="true" />
                <span className="choice-name">{group.title}</span>
                {group.locked ? <span className="badge">{t.organization.list.folderLockedBadge}</span> : null}
                {currentGroupId === group.id ? <span className="badge">{text.current}</span> : null}
              </button>
            </li>
          ))}
        </ul>
        {groups && groups.length === 0 ? <p className="muted">{text.noFolders}</p> : null}
      </section>
      <form className="dialog-form" onSubmit={submitNew}>
        <label className="field">
          <span className="field-label">{text.newTitle}</span>
          <input
            className="input"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            maxLength={PANEL_LIMITS.groupTitle}
          />
        </label>
        <div className="dialog-actions">
          <button type="button" className="btn btn-quiet" onClick={onClose}>
            {text.cancel}
          </button>
          <button type="submit" className="btn btn-primary" disabled={organize.busy || title.trim() === ""}>
            {text.createAndMove}
          </button>
        </div>
      </form>
      {error ? <ErrorNotice message={error} /> : null}
    </Dialog>
  );
}
