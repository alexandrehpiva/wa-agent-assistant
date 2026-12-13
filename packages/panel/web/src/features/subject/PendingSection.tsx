import { useState } from "react";
import type { PanelEvent } from "../../api/types.js";
import { t } from "../../i18n/pt-BR.js";
import { ErrorNotice, LoadingLine } from "../../ui/Notice.js";
import { TimeStamp } from "../../ui/TimeStamp.js";
import { usePendingEvents } from "./use-events.js";

interface Props {
  scope: string;
  unplaced: boolean;
  onResolve: (event: PanelEvent) => void;
  onReopen: (event: PanelEvent) => void;
}

const DONE_BY_TEXT = {
  owner: t.pending.doneByOwner,
  agent: t.pending.doneByAgent,
} as const;

/** "Resolvida automaticamente" when the classifier closed it on its own; "Concluída (por quem)" otherwise. */
function doneLabel(relative: string, doneBy: NonNullable<PanelEvent["pending"]>["doneBy"]): string {
  if (doneBy === "classifier") return t.pending.doneAutomatically(relative);
  return t.pending.doneAt(relative, doneBy ? DONE_BY_TEXT[doneBy] : "");
}

function PendingRow({ event, onAction }: { event: PanelEvent; onAction: (event: PanelEvent) => void }) {
  const pending = event.pending;
  if (!pending) return null;
  const isOpen = pending.status === "open";
  const linked = pending.linkedOutgoingIds?.length ?? 0;
  return (
    <li className="pending-row" data-status={pending.status}>
      <div className="pending-text">
        <p className="pending-title">{pending.title}</p>
        <p className="pending-meta">
          {isOpen || pending.doneAt === null ? (
            <TimeStamp at={pending.openedAt} prefix={t.pending.openedAt} />
          ) : (
            <TimeStamp at={pending.doneAt} prefix={(relative) => doneLabel(relative, pending.doneBy)} />
          )}
          {linked > 0 ? <span className="pending-linked">{` · ${t.pending.linked(linked)}`}</span> : null}
        </p>
      </div>
      <button
        type="button"
        className={isOpen ? "btn btn-primary" : "btn btn-quiet"}
        onClick={() => onAction(event)}
        aria-label={`${isOpen ? t.pending.resolve : t.pending.reopen}: ${pending.title}`}
      >
        {isOpen ? t.pending.resolve : t.pending.reopen}
      </button>
    </li>
  );
}

export function PendingSection({ scope, unplaced, onResolve, onReopen }: Props) {
  const [showDone, setShowDone] = useState(false);
  const open = usePendingEvents(scope, "pending_open");
  const done = usePendingEvents(scope, "pending_done", showDone);

  return (
    <section className="section" aria-labelledby="pending-heading">
      <div className="section-head">
        <h2 id="pending-heading">{t.pending.heading}</h2>
        <label className="switch">
          <input type="checkbox" checked={showDone} onChange={(e) => setShowDone(e.target.checked)} />
          <span>{t.pending.showDone}</span>
        </label>
      </div>
      {open.loading ? <LoadingLine label={t.pending.loading} /> : null}
      {open.error && !open.data ? <ErrorNotice message={t.pending.loadError} /> : null}
      {open.data && open.data.events.length === 0 ? (
        <p className="empty">{unplaced ? t.pending.emptyUnplaced : t.pending.empty}</p>
      ) : null}
      {open.data && open.data.events.length > 0 ? (
        <ul className="pending-list" aria-label={t.pending.heading}>
          {open.data.events.map((event) => (
            <PendingRow key={event.id} event={event} onAction={onResolve} />
          ))}
        </ul>
      ) : null}
      {showDone ? (
        <div className="done-block">
          <h3>{t.pending.doneHeading}</h3>
          {done.loading ? <LoadingLine label={t.pending.loading} /> : null}
          {done.error && !done.data ? <ErrorNotice message={t.pending.loadError} /> : null}
          {done.data && done.data.events.length === 0 ? <p className="empty">{t.pending.doneEmpty}</p> : null}
          {done.data && done.data.events.length > 0 ? (
            <ul className="pending-list" aria-label={t.pending.doneHeading}>
              {done.data.events.map((event) => (
                <PendingRow key={event.id} event={event} onAction={onReopen} />
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
