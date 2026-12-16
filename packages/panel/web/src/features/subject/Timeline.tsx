import type { PanelEvent } from "../../api/types.js";
import { t } from "../../i18n/pt-BR.js";
import { ErrorNotice, LoadingLine } from "../../ui/Notice.js";
import { useSubjects } from "../subjects/use-subjects.js";
import { EventItem } from "./EventItem.js";
import { useTimeline } from "./use-events.js";

interface Props {
  scope: string;
  onMove: (event: PanelEvent, subjectId: string | null) => void;
  onOpenView: (viewId: string) => void;
}

export function Timeline({ scope, onMove, onOpenView }: Props) {
  const timeline = useTimeline(scope);
  const targets = useSubjects("open").data ?? [];
  const events = timeline.data ? [...timeline.data.events].sort((a, b) => b.at - a.at) : [];

  return (
    <section className="section" aria-labelledby="timeline-heading">
      <div className="section-head">
        <h2 id="timeline-heading">{t.timeline.heading}</h2>
      </div>
      {timeline.loading ? <LoadingLine label={t.timeline.loading} /> : null}
      {timeline.error && !timeline.data ? <ErrorNotice message={t.timeline.loadError} /> : null}
      {timeline.data && events.length === 0 ? <p className="empty">{t.timeline.empty}</p> : null}
      {events.length > 0 ? (
        <ol className="timeline" aria-label={t.timeline.heading}>
          {events.map((event) => (
            <EventItem
              key={event.id}
              event={event}
              moveTargets={targets}
              onMove={onMove}
              onOpenView={onOpenView}
            />
          ))}
        </ol>
      ) : null}
      {timeline.loadMoreFailed ? <ErrorNotice message={t.timeline.loadError} /> : null}
      {timeline.data?.hasMore ? (
        <button
          type="button"
          className="btn btn-quiet load-more"
          onClick={timeline.loadMore}
          disabled={timeline.loadingMore}
        >
          {timeline.loadingMore ? t.timeline.loadingMore : t.timeline.loadMore}
        </button>
      ) : null}
    </section>
  );
}
