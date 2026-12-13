import { type FormEvent, useState } from "react";
import type { Subject } from "../../api/types.js";
import { useApi, useCache } from "../../data/context.js";
import { isSubjectDetail, isSubjectList } from "../../data/keys.js";
import { t } from "../../i18n/pt-BR.js";
import { ErrorNotice } from "../../ui/Notice.js";
import { SessionChips } from "../../ui/SessionChips.js";
import { TimeStamp } from "../../ui/TimeStamp.js";

export function SubjectHeader({ subject }: { subject: Subject }) {
  const api = useApi();
  const cache = useCache();
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(subject.title);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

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
        </div>
      )}
      <p className="subject-status-line">{subject.status || t.subjects.noStatus}</p>
      <div className="subject-facts">
        <SessionChips sessions={subject.sessions} />
        {subject.sessions.length === 0 ? <span className="muted">{t.header.noSessions}</span> : null}
        <span className="muted">
          <TimeStamp at={subject.lastActivityAt} prefix={t.subjects.lastActivity} />
        </span>
      </div>
      {error ? <ErrorNotice message={error} /> : null}
    </header>
  );
}
