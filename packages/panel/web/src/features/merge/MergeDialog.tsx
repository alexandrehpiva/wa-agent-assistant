import { useState } from "react";
import type { Subject } from "../../api/types.js";
import { t } from "../../i18n/pt-BR.js";
import { Dialog } from "../../ui/Dialog.js";
import { ErrorNotice, LoadingLine } from "../../ui/Notice.js";
import { useSubjects } from "../subjects/use-subjects.js";
import { mergeCandidates } from "./candidates.js";
import { MergePreview } from "./MergePreview.js";

const text = t.merge;

function ChooseDestination({
  source,
  onChoose,
  onCancel,
}: {
  source: Subject;
  onChoose: (subject: Subject) => void;
  onCancel: () => void;
}) {
  const open = useSubjects("open");
  const closed = useSubjects("closed");
  const [search, setSearch] = useState("");
  const loading = open.loading || closed.loading;
  const failed = (open.error && !open.data) || (closed.error && !closed.data);
  const all = [...(open.data ?? []), ...(closed.data ?? [])];
  const candidates = mergeCandidates(source, all, search);
  const anyOther = mergeCandidates(source, all, "").length > 0;

  return (
    <>
      <p className="dialog-lead">{text.chooseLead(source.title)}</p>
      <label className="field">
        <span className="field-label">{text.searchLabel}</span>
        <input
          className="input"
          type="search"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          data-autofocus
        />
      </label>
      {loading ? <LoadingLine label={t.subjects.loading} /> : null}
      {failed ? <ErrorNotice message={text.candidatesLoadError} /> : null}
      {!loading && !failed && !anyOther ? <p className="muted">{text.noCandidates}</p> : null}
      {!loading && anyOther && candidates.length === 0 ? <p className="muted">{text.noMatch}</p> : null}
      {candidates.length > 0 ? (
        <section aria-label={text.candidates}>
          <ul className="choice-list merge-candidates">
            {candidates.map((subject) => (
              <li key={subject.id}>
                <button type="button" className="choice" onClick={() => onChoose(subject)}>
                  <span className="choice-name">{subject.title}</span>
                  {subject.state === "closed" ? <span className="badge">{text.closedBadge}</span> : null}
                  {subject.locked ? <span className="badge">{t.organization.list.lockedBadge}</span> : null}
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <div className="dialog-actions">
        <button type="button" className="btn btn-quiet" onClick={onCancel}>
          {text.cancel}
        </button>
      </div>
    </>
  );
}

/** "Mesclar com outro assunto": first the destination, then what will change, then Aplicar. */
export function MergeDialog({ source, onClose }: { source: Subject; onClose: () => void }) {
  const [destination, setDestination] = useState<Subject | null>(null);
  return (
    <Dialog
      title={
        destination ? text.previewTitle(source.title, destination.title) : text.chooseTitle(source.title)
      }
      onClose={onClose}
    >
      {destination ? (
        <MergePreview
          key={destination.id}
          source={source}
          destination={destination}
          onApplied={onClose}
          onBack={() => setDestination(null)}
          onCancel={onClose}
        />
      ) : (
        <ChooseDestination source={source} onChoose={setDestination} onCancel={onClose} />
      )}
    </Dialog>
  );
}
