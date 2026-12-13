import { PANEL_LIMITS } from "@wa-agent/contracts";
import { type FormEvent, useState } from "react";
import type { Subject } from "../../api/types.js";
import { t } from "../../i18n/pt-BR.js";
import { Dialog } from "../../ui/Dialog.js";
import { InfoNotice } from "../../ui/InfoNotice.js";
import { ErrorNotice } from "../../ui/Notice.js";
import { useOrganize } from "./use-organize.js";

const text = t.organization.editSubject;
const limits = PANEL_LIMITS;

/** Name, situation and description of a subject in one window; only what changed is written. */
export function EditSubjectDialog({ subject, onClose }: { subject: Subject; onClose: () => void }) {
  const organize = useOrganize();
  const [title, setTitle] = useState(subject.title);
  const [status, setStatus] = useState(subject.status);
  const [description, setDescription] = useState(subject.description ?? "");
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    const result = await organize.editSubject(subject, {
      title: title.trim(),
      status: status.trim(),
      description: description.trim(),
    });
    if (result.ok) onClose();
    else setError(result.message);
  }

  return (
    <Dialog title={text.title} onClose={onClose}>
      {subject.locked ? <InfoNotice>{t.organization.lockedNotice.subject}</InfoNotice> : null}
      <form className="dialog-form" onSubmit={(event) => void submit(event)}>
        <label className="field">
          <span className="field-label">{text.name}</span>
          <input
            className="input"
            value={title}
            maxLength={limits.subjectTitle}
            onChange={(event) => setTitle(event.target.value)}
          />
        </label>
        <label className="field">
          <span className="field-label">{text.status}</span>
          <textarea
            className="input"
            rows={3}
            value={status}
            maxLength={limits.subjectStatus}
            onChange={(event) => setStatus(event.target.value)}
          />
        </label>
        <label className="field">
          <span className="field-label">{text.description}</span>
          <textarea
            className="input"
            rows={3}
            value={description}
            maxLength={limits.subjectDescription}
            onChange={(event) => setDescription(event.target.value)}
          />
        </label>
        {error ? <ErrorNotice message={error} /> : null}
        <div className="dialog-actions">
          <button type="button" className="btn btn-quiet" onClick={onClose}>
            {text.cancel}
          </button>
          <button type="submit" className="btn btn-primary" disabled={organize.busy || title.trim() === ""}>
            {text.save}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
