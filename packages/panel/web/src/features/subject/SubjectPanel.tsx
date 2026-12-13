import { useState } from "react";
import type { Subject } from "../../api/types.js";
import { NO_SUBJECT_SCOPE } from "../../data/keys.js";
import { t } from "../../i18n/pt-BR.js";
import { ErrorNotice } from "../../ui/Notice.js";
import { PendingSection } from "./PendingSection.js";
import { SubjectHeader } from "./SubjectHeader.js";
import { Timeline } from "./Timeline.js";
import { useEventActions } from "./use-event-actions.js";
import { ViewsSection } from "./ViewsSection.js";

/** The body of a subject, or of the "Sem assunto" bucket when `subject` is null. Mount it with `key={scope}`. */
export function SubjectPanel({ subject }: { subject: Subject | null }) {
  const scope = subject?.id ?? NO_SUBJECT_SCOPE;
  const actions = useEventActions();
  const [openViewId, setOpenViewId] = useState<string | null>(null);

  return (
    <div className="panel">
      {subject ? (
        <SubjectHeader subject={subject} />
      ) : (
        <header className="subject-header">
          <h2 className="subject-heading">{t.workspace.unplacedHeading}</h2>
          <p className="subject-status-line">{t.workspace.unplacedHint}</p>
        </header>
      )}
      {actions.error ? <ErrorNotice message={actions.error} /> : null}
      <PendingSection
        scope={scope}
        unplaced={!subject}
        subject={subject ? { id: subject.id, title: subject.title } : null}
        onResolve={actions.resolve}
        onReopen={actions.reopen}
      />
      {subject ? (
        <ViewsSection subjectId={subject.id} openViewId={openViewId} onToggle={setOpenViewId} />
      ) : null}
      <Timeline scope={scope} onMove={actions.move} onOpenView={setOpenViewId} />
    </div>
  );
}
