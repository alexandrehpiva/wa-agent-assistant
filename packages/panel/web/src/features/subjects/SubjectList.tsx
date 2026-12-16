import { useState } from "react";
import type { Subject } from "../../api/types.js";
import { t } from "../../i18n/pt-BR.js";
import { type Route, UNPLACED_HREF } from "../../routes.js";
import { ErrorNotice, LoadingLine } from "../../ui/Notice.js";
import { OrganizeDialog } from "../groups/OrganizeDialog.js";
import { SelectionBar } from "../groups/SelectionBar.js";
import { SubjectsByFolder } from "../groups/SubjectsByFolder.js";
import { useGroups } from "../groups/use-groups.js";
import { useOrganize } from "../groups/use-organize.js";
import { useOrganizeDialog } from "../groups/use-organize-dialog.js";
import { UNPLACED_COUNT_LIMIT, useSubjects, useUnplacedCount } from "./use-subjects.js";

type Filter = "open" | "closed";

const words = t.organization.list;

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
  const [showArchived, setShowArchived] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [checkedIds, setCheckedIds] = useState<ReadonlySet<string>>(new Set());
  const { data, error, loading } = useSubjects(filter);
  const active = useGroups("active");
  const archived = useGroups("archived", showArchived);
  const organize = useOrganize();
  const dialog = useOrganizeDialog();
  const selectedId = route.kind === "subject" ? route.id : null;

  const checked = (data ?? []).filter((subject) => checkedIds.has(subject.id));

  function toggleChecked(subject: Subject) {
    setCheckedIds((current) => {
      const next = new Set(current);
      if (!next.delete(subject.id)) next.add(subject.id);
      return next;
    });
  }

  function stopSelecting() {
    setSelecting(false);
    setCheckedIds(new Set());
  }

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
      <div className="list-tools">
        <button
          type="button"
          className="btn"
          onClick={() => dialog.open({ kind: "folder-form", group: null })}
        >
          {words.newFolder}
        </button>
        <button
          type="button"
          className="btn"
          aria-pressed={selecting}
          onClick={() => (selecting ? stopSelecting() : setSelecting(true))}
        >
          {selecting ? words.selectDone : words.select}
        </button>
        <label className="check">
          <input
            type="checkbox"
            checked={showArchived}
            onChange={(event) => setShowArchived(event.target.checked)}
          />
          {words.showArchived}
        </label>
      </div>
      {selecting ? (
        <SelectionBar
          count={checked.length}
          onMove={() => dialog.open({ kind: "move", subjects: checked, onMoved: stopSelecting })}
          onClear={() => setCheckedIds(new Set())}
        />
      ) : null}
      <UnplacedRow selected={route.kind === "none"} />
      {loading || (data !== undefined && active.loading) ? <LoadingLine label={t.subjects.loading} /> : null}
      {error && !data ? <ErrorNotice message={t.subjects.loadError} /> : null}
      {active.error && !active.data ? <ErrorNotice message={words.foldersLoadError} /> : null}
      {data && data.length === 0 && (active.data ?? []).length === 0 ? (
        <p className="empty">{filter === "open" ? t.subjects.emptyOpen : t.subjects.emptyClosed}</p>
      ) : null}
      {data && !active.loading ? (
        <SubjectsByFolder
          subjects={data}
          filter={filter}
          activeGroups={active.data ?? []}
          archivedGroups={showArchived ? (archived.data ?? []) : []}
          selectedId={selectedId}
          selecting={selecting}
          checkedIds={checkedIds}
          onCheck={toggleChecked}
          organize={organize}
          open={dialog.open}
        />
      ) : null}
      <OrganizeDialog request={dialog.request} onClose={dialog.close} />
    </nav>
  );
}
