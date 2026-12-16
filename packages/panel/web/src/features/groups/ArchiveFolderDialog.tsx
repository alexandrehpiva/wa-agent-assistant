import { useState } from "react";
import type { GroupView } from "../../api/types.js";
import { t } from "../../i18n/pt-BR.js";
import { Dialog } from "../../ui/Dialog.js";
import { InfoNotice } from "../../ui/InfoNotice.js";
import { ErrorNotice, LoadingLine } from "../../ui/Notice.js";
import { useSubjects } from "../subjects/use-subjects.js";
import { useOrganize } from "./use-organize.js";

const text = t.organization.archive;

/**
 * Archiving a folder needs it empty. When it still has subjects the owner is offered to take them out first: one
 * batch does both, so a single undo brings the folder and its subjects back.
 */
export function ArchiveFolderDialog({ group, onClose }: { group: GroupView; onClose: () => void }) {
  const organize = useOrganize();
  const open = useSubjects("open");
  const closed = useSubjects("closed");
  const [error, setError] = useState<string | null>(null);

  const loading = open.loading || closed.loading;
  const inside = [...(open.data ?? []), ...(closed.data ?? [])].filter(
    (subject) => subject.groupId === group.id,
  );

  async function confirm() {
    setError(null);
    const result =
      inside.length === 0
        ? await organize.setFolderArchived(group, true)
        : await organize.archiveFolderWithSubjects(group, inside);
    if (result.ok) onClose();
    else setError(result.message);
  }

  return (
    <Dialog title={text.title(group.title)} onClose={onClose}>
      {loading ? <LoadingLine label={t.subjects.loading} /> : null}
      {!loading ? (
        <p className="dialog-lead">
          {inside.length === 0 ? text.emptyBody : text.withSubjects(inside.length)}
        </p>
      ) : null}
      {group.locked ? <InfoNotice>{t.organization.lockedNotice.folder}</InfoNotice> : null}
      {error ? <ErrorNotice message={error} /> : null}
      <div className="dialog-actions">
        <button type="button" className="btn btn-quiet" onClick={onClose}>
          {text.cancel}
        </button>
        <button
          type="button"
          className="btn btn-primary"
          disabled={loading || organize.busy}
          onClick={() => void confirm()}
        >
          {inside.length === 0 ? text.confirm : text.confirmWithSubjects}
        </button>
      </div>
    </Dialog>
  );
}
