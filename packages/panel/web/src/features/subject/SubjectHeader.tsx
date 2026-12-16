import { type FormEvent, useState } from "react";
import type { Subject } from "../../api/types.js";
import { useApi, useCache } from "../../data/context.js";
import { isSubjectDetail, isSubjectList } from "../../data/keys.js";
import { t } from "../../i18n/pt-BR.js";
import { ActionMenu } from "../../ui/ActionMenu.js";
import { ErrorNotice } from "../../ui/Notice.js";
import { SessionChips } from "../../ui/SessionChips.js";
import { TimeStamp } from "../../ui/TimeStamp.js";
import { OrganizeDialog } from "../groups/OrganizeDialog.js";
import { subjectMenuItems } from "../groups/subject-menu.js";
import { useGroups } from "../groups/use-groups.js";
import { useOrganize } from "../groups/use-organize.js";
import { useOrganizeDialog } from "../groups/use-organize-dialog.js";

export function SubjectHeader({ subject }: { subject: Subject }) {
  const api = useApi();
  const cache = useCache();
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(subject.title);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const organize = useOrganize();
  const dialog = useOrganizeDialog();
  const { data: groups } = useGroups("active");
  const folder = groups?.find((group) => group.id === subject.groupId);

  async function update(patch: { title?: string; state?: "open" | "closed" }) {
    setBusy(true);
    setError(null);
    try {
      await api.patchSubject(subject.id, patch);
      setRenaming(false);
    } catch {
      setError(t.header.updateError);
    } finally {
      setBusy(false);
      cache.invalidate((id) => isSubjectList(id) || isSubjectDetail(id));
    }
  }

  function submitRename(event: FormEvent) {
    event.preventDefault();
    const title = draft.trim();
    if (title === "" || title === subject.title) {
      setRenaming(false);
      return;
    }
    void update({ title });
  }

  const isOpen = subject.state === "open";
  return (
    <header className="subject-header">
      {renaming ? (
        <form
          className="rename-form"
          onSubmit={submitRename}
          onKeyDown={(e) => e.key === "Escape" && setRenaming(false)}
        >
          <input
            className="input"
            aria-label={t.header.renameLabel}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
          />
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {t.header.save}
          </button>
          <button type="button" className="btn btn-quiet" onClick={() => setRenaming(false)}>
            {t.header.cancel}
          </button>
        </form>
      ) : (
        <div className="title-row">
          <h2 className="subject-heading">{subject.title}</h2>
          {isOpen ? null : <span className="badge">{t.subjects.closedBadge}</span>}
          {subject.locked ? <span className="badge">{t.organization.list.lockedBadge}</span> : null}
          <button
            type="button"
            className="btn btn-quiet"
            onClick={() => {
              setDraft(subject.title);
              setRenaming(true);
            }}
          >
            {t.header.rename}
          </button>
          <button
            type="button"
            className="btn btn-quiet"
            disabled={busy}
            onClick={() => update({ state: isOpen ? "closed" : "open" })}
          >
            {isOpen ? t.header.close : t.header.reopen}
          </button>
          <ActionMenu
            label={t.organization.subjectMenu.moreActions}
            items={subjectMenuItems(subject, organize, dialog.open)}
          />
        </div>
      )}
      <p className="subject-status-line">{subject.status || t.subjects.noStatus}</p>
      {subject.description ? <p className="subject-description">{subject.description}</p> : null}
      <div className="subject-facts">
        <SessionChips sessions={subject.sessions} />
        {subject.sessions.length === 0 ? <span className="muted">{t.header.noSessions}</span> : null}
        {folder ? <span className="muted">{t.organization.header.folderLine(folder.title)}</span> : null}
        <span className="muted">
          <TimeStamp at={subject.lastActivityAt} prefix={t.subjects.lastActivity} />
        </span>
      </div>
      {error ? <ErrorNotice message={error} /> : null}
      <OrganizeDialog request={dialog.request} onClose={dialog.close} />
    </header>
  );
}
