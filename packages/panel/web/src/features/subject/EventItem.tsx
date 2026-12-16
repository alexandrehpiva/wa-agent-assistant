import { useId, useState } from "react";
import type { PanelEvent, Subject } from "../../api/types.js";
import { t } from "../../i18n/pt-BR.js";
import { KindIcon } from "../../ui/KindIcon.js";
import { SessionChips } from "../../ui/SessionChips.js";
import { TimeStamp } from "../../ui/TimeStamp.js";
import { MessageContext } from "./MessageContext.js";

interface Props {
  event: PanelEvent;
  moveTargets: Subject[];
  onMove: (event: PanelEvent, subjectId: string | null) => void;
  onOpenView: (viewId: string) => void;
}

const UNPLACED_OPTION = "";
const PLACEHOLDER_OPTION = "__placeholder__";

export function EventItem({ event, moveTargets, onMove, onOpenView }: Props) {
  const [showMessage, setShowMessage] = useState(false);
  const messageId = useId();
  const canShowMessage = event.source.type === "whatsapp";
  const linked = event.pending?.linkedOutgoingIds?.length ?? 0;
  const targets = moveTargets.filter((subject) => subject.id !== event.subjectId);

  return (
    <li className="event" data-kind={event.kind}>
      <span className="event-rail" aria-hidden="true">
        <KindIcon kind={event.kind} />
      </span>
      <article className="event-body">
        <header className="event-head">
          <span className="event-kind">{t.kinds[event.kind]}</span>
          <TimeStamp at={event.at} />
          {event.pending ? (
            <span className="badge" data-pending={event.pending.status}>
              {event.pending.status === "open" ? t.timeline.pendingOpen : t.timeline.pendingDone}
            </span>
          ) : null}
          {linked > 0 ? <span className="badge pending-linked">{t.pending.linked(linked)}</span> : null}
        </header>
        <p className="event-summary">{event.summary}</p>
        <SessionChips sessions={event.sessions} />
        <div className="event-actions">
          {canShowMessage ? (
            <button
              type="button"
              className="btn btn-quiet"
              aria-expanded={showMessage}
              aria-controls={messageId}
              onClick={() => setShowMessage((value) => !value)}
            >
              {showMessage ? t.timeline.hideMessage : t.timeline.showMessage}
            </button>
          ) : null}
          {event.viewId ? (
            <button
              type="button"
              className="btn btn-quiet"
              onClick={() => onOpenView(event.viewId as string)}
            >
              {t.timeline.openView}
            </button>
          ) : null}
          <select
            className="move-select"
            aria-label={`${t.timeline.moveLabel}: ${event.summary}`}
            value={PLACEHOLDER_OPTION}
            onChange={(e) => onMove(event, e.target.value === UNPLACED_OPTION ? null : e.target.value)}
          >
            <option value={PLACEHOLDER_OPTION} disabled>
              {t.timeline.movePlaceholder}
            </option>
            {event.subjectId !== null ? (
              <option value={UNPLACED_OPTION}>{t.timeline.moveToNone}</option>
            ) : null}
            {targets.map((subject) => (
              <option key={subject.id} value={subject.id}>
                {subject.title}
              </option>
            ))}
          </select>
        </div>
        <div id={messageId}>{showMessage ? <MessageContext eventId={event.id} /> : null}</div>
      </article>
    </li>
  );
}
