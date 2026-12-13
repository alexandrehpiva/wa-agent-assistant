import { useState } from "react";
import type { PanelEvent } from "../../api/types.js";
import { t } from "../../i18n/pt-BR.js";
import { ErrorNotice, LoadingLine } from "../../ui/Notice.js";
import { TimeStamp } from "../../ui/TimeStamp.js";
import { useChatSheet } from "../chat/ChatProvider.js";
import { PendingSheet } from "../pending/PendingSheet.js";
import { choiceOf } from "../pending/pending-choice.js";
import { usePendingDone } from "../pending/use-pending-done.js";
import type { StatusOutcome } from "./use-event-actions.js";
import { usePendingEvents } from "./use-events.js";

interface Props {
  scope: string;
  unplaced: boolean;
  /** The subject the list belongs to; `null` for the items outside any subject. */
  subject: { id: string; title: string } | null;
  onResolve: (event: PanelEvent) => Promise<StatusOutcome>;
  onReopen: (event: PanelEvent) => Promise<StatusOutcome>;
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

interface RowProps {
  event: PanelEvent;
  subject: { id: string; title: string } | null;
  onOpen: (event: PanelEvent) => void;
  onMarkDone: (event: PanelEvent) => void;
  onReopen: (event: PanelEvent) => void;
}

function PendingRow({ event, subject, onOpen, onMarkDone, onReopen }: RowProps) {
  const chat = useChatSheet();
  const pending = event.pending;
  if (!pending) return null;
  const isOpen = pending.status === "open";
  const linked = pending.linkedOutgoingIds?.length ?? 0;
  return (
    <li className="pending-row" data-status={pending.status}>
      <button
        type="button"
        className="pending-text"
        onClick={() => onOpen(event)}
        aria-label={`${t.pending.openDetails}: ${pending.title}`}
      >
        <span className="pending-title">{pending.title}</span>
        <span className="pending-meta">
          {isOpen || pending.doneAt === null ? (
            <TimeStamp at={pending.openedAt} prefix={t.pending.openedAt} />
          ) : (
            <TimeStamp at={pending.doneAt} prefix={(relative) => doneLabel(relative, pending.doneBy)} />
          )}
          {linked > 0 ? <span className="pending-linked">{` · ${t.pending.linked(linked)}`}</span> : null}
        </span>
      </button>
      <div className="pending-actions">
        {isOpen ? (
          <>
            {chat.available ? (
              <button
                type="button"
                className="btn btn-primary"
                onClick={() =>
                  chat.open({
                    subject: subject ?? undefined,
                    pendingRefs: [choiceOf(event, subject)],
                    draft: t.pending.treatDraft,
                  })
                }
                aria-label={`${t.pending.treatInChat}: ${pending.title}`}
              >
                {t.pending.treatInChat}
              </button>
            ) : null}
            <button
              type="button"
              className="btn btn-quiet pending-done-button"
              onClick={() => onMarkDone(event)}
              aria-label={`${t.pending.markDone}: ${pending.title}`}
            >
              {t.pending.markDone}
            </button>
          </>
        ) : (
          <button
            type="button"
            className="btn btn-quiet"
            onClick={() => onReopen(event)}
            aria-label={`${t.pending.reopen}: ${pending.title}`}
          >
            {t.pending.reopen}
          </button>
        )}
      </div>
    </li>
  );
}

export function PendingSection({ scope, unplaced, subject, onResolve, onReopen }: Props) {
  const [showDone, setShowDone] = useState(false);
  const [sheetEvent, setSheetEvent] = useState<PanelEvent | null>(null);
  const done = usePendingDone({ onResolve, onReopen, onDone: () => setSheetEvent(null) });
  const open = usePendingEvents(scope, "pending_open");
  const doneList = usePendingEvents(scope, "pending_done", showDone);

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
            <PendingRow
              key={event.id}
              event={event}
              subject={subject}
              onOpen={setSheetEvent}
              onMarkDone={done.request}
              onReopen={done.reopen}
            />
          ))}
        </ul>
      ) : null}
      {showDone ? (
        <div className="done-block">
          <h3>{t.pending.doneHeading}</h3>
          {doneList.loading ? <LoadingLine label={t.pending.loading} /> : null}
          {doneList.error && !doneList.data ? <ErrorNotice message={t.pending.loadError} /> : null}
          {doneList.data && doneList.data.events.length === 0 ? (
            <p className="empty">{t.pending.doneEmpty}</p>
          ) : null}
          {doneList.data && doneList.data.events.length > 0 ? (
            <ul className="pending-list" aria-label={t.pending.doneHeading}>
              {doneList.data.events.map((event) => (
                <PendingRow
                  key={event.id}
                  event={event}
                  subject={subject}
                  onOpen={setSheetEvent}
                  onMarkDone={done.request}
                  onReopen={done.reopen}
                />
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      {sheetEvent && !done.confirming ? (
        <PendingSheet
          event={sheetEvent}
          subject={subject}
          onClose={() => setSheetEvent(null)}
          onMarkDone={done.request}
          onReopen={(event) => {
            setSheetEvent(null);
            void done.reopen(event);
          }}
        />
      ) : null}
      {done.dialog}
    </section>
  );
}
