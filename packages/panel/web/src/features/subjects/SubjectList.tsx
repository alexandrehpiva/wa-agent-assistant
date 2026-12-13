import { useState } from "react";
import type { Subject } from "../../api/types.js";
import { t } from "../../i18n/pt-BR.js";
import { type Route, subjectHref, UNPLACED_HREF } from "../../routes.js";
import { ErrorNotice, LoadingLine } from "../../ui/Notice.js";
import { SessionChips } from "../../ui/SessionChips.js";
import { TimeStamp } from "../../ui/TimeStamp.js";
import { UNPLACED_COUNT_LIMIT, useSubjects, useUnplacedCount } from "./use-subjects.js";

type Filter = "open" | "closed";

function SubjectRow({ subject, selected }: { subject: Subject; selected: boolean }) {
  const pending = subject.openPendingCount;
  return (
    <li>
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
            <TimeStamp at={subject.lastActivityAt} />
          </span>
        </span>
      </a>
    </li>
  );
}

function UnplacedRow({ selected }: { selected: boolean }) {
  const { data } = useUnplacedCount();
  const count = data?.events.length ?? 0;
  const capped = data?.hasMore ?? false;
  return (
    <a
      className="subject-row subject-row-unplaced"
      href={UNPLACED_HREF}
      aria-current={selected ? "page" : undefined}
    >
      <span
        className="subject-count"
        role="img"
        aria-label={data ? t.subjects.unplacedCount(count, capped) : t.subjects.noSubjectTitle}
      >
        {capped ? `${UNPLACED_COUNT_LIMIT - 1}+` : count}
      </span>
      <span className="subject-body">
        <span className="subject-title">{t.subjects.noSubjectTitle}</span>
        <span className="subject-status">{t.subjects.noSubjectHint}</span>
      </span>
    </a>
  );
}

export function SubjectList({ route }: { route: Route }) {
  const [filter, setFilter] = useState<Filter>("open");
  const { data, error, loading } = useSubjects(filter);
  const selectedId = route.kind === "subject" ? route.id : null;

  return (
    <nav className="subject-list" aria-label={t.subjects.listLabel}>
      <header className="list-head">
        <h2>{t.subjects.heading}</h2>
        <fieldset className="segmented">
          <legend className="sr-only">{t.subjects.filterLabel}</legend>
          <button type="button" aria-pressed={filter === "open"} onClick={() => setFilter("open")}>
            {t.subjects.filterOpen}
          </button>
          <button type="button" aria-pressed={filter === "closed"} onClick={() => setFilter("closed")}>
            {t.subjects.filterClosed}
          </button>
        </fieldset>
      </header>
      <UnplacedRow selected={route.kind === "none"} />
      {loading ? <LoadingLine label={t.subjects.loading} /> : null}
      {error && !data ? <ErrorNotice message={t.subjects.loadError} /> : null}
      {data && data.length === 0 ? (
        <p className="empty">{filter === "open" ? t.subjects.emptyOpen : t.subjects.emptyClosed}</p>
      ) : null}
      {data ? (
        <ul className="rows">
          {data.map((subject) => (
            <SubjectRow key={subject.id} subject={subject} selected={subject.id === selectedId} />
          ))}
        </ul>
      ) : null}
    </nav>
  );
}
