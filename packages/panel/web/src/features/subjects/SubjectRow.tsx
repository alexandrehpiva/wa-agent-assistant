import type { Subject } from "../../api/types.js";
import { t } from "../../i18n/pt-BR.js";
import { subjectHref } from "../../routes.js";
import { SessionChips } from "../../ui/SessionChips.js";
import { TimeStamp } from "../../ui/TimeStamp.js";

/** The link of one subject in the list: pending count, title, situation, sessions and last activity. */
export function SubjectRow({ subject, selected }: { subject: Subject; selected: boolean }) {
  const pending = subject.openPendingCount;
  return (
    <a
      className="subject-row"
      href={subjectHref(subject.id)}
      aria-current={selected ? "page" : undefined}
      data-has-pending={pending > 0}
    >
      <span className="subject-count" role="img" aria-label={t.subjects.pendingCount(pending)}>
        {pending}
      </span>
      <span className="subject-body">
        <span className="subject-title">{subject.title}</span>
        <span className="subject-status">{subject.status || t.subjects.noStatus}</span>
        <SessionChips sessions={subject.sessions} />
        <span className="subject-meta">
          {subject.state === "closed" ? <span className="badge">{t.subjects.closedBadge}</span> : null}
          {subject.locked ? <span className="badge">{t.organization.list.lockedBadge}</span> : null}
          <TimeStamp at={subject.lastActivityAt} />
        </span>
      </span>
    </a>
  );
}
