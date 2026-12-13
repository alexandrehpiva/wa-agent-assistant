import type { PanelEvent } from "../../api/types.js";
import { t } from "../../i18n/pt-BR.js";
import { TimeStamp } from "../../ui/TimeStamp.js";

const text = t.merge;

interface Props {
  events: readonly PanelEvent[];
  excluded: ReadonlySet<string>;
  onToggle: (eventId: string) => void;
  onAll: (checked: boolean) => void;
}

/** The messages that would move, each with a checkbox: the ones left unchecked stay in the subject they are in. */
export function MergeEventList({ events, excluded, onToggle, onAll }: Props) {
  if (events.length === 0) return null;
  const allChecked = excluded.size === 0;
  return (
    <section className="merge-events" aria-labelledby="merge-events-heading">
      <div className="merge-events-head">
        <h3 id="merge-events-heading" className="merge-heading">
          {text.eventsHeading}
        </h3>
        <button type="button" className="btn btn-quiet" onClick={() => onAll(!allChecked)}>
          {allChecked ? text.clearAll : text.selectAll}
        </button>
      </div>
      <p className="muted">{text.eventsHint}</p>
      <ul className="merge-event-list">
        {events.map((event) => (
          <li key={event.id}>
            <label className="merge-event">
              <input type="checkbox" checked={!excluded.has(event.id)} onChange={() => onToggle(event.id)} />
              <span className="merge-event-body">
                <span className="merge-event-summary">{event.summary}</span>
                <span className="muted">
                  {t.kinds[event.kind]} <TimeStamp at={event.at} />
                  {event.pending?.status === "open" ? ` · ${t.timeline.pendingOpen}` : ""}
                </span>
              </span>
            </label>
          </li>
        ))}
      </ul>
    </section>
  );
}
