import { useCallback } from "react";
import { useApi } from "../../data/context.js";
import { queryKeys } from "../../data/keys.js";
import { useQuery } from "../../data/use-query.js";
import { t } from "../../i18n/pt-BR.js";
import { ErrorNotice, LoadingLine } from "../../ui/Notice.js";
import { TimeStamp } from "../../ui/TimeStamp.js";
import { ViewViewer } from "./ViewViewer.js";

interface Props {
  subjectId: string;
  openViewId: string | null;
  onToggle: (viewId: string | null) => void;
}

export function ViewsSection({ subjectId, openViewId, onToggle }: Props) {
  const api = useApi();
  const fetcher = useCallback(() => api.listViews(subjectId), [api, subjectId]);
  const { data, error, loading } = useQuery(queryKeys.views(subjectId), fetcher);
  const views = data ? [...data].sort((a, b) => b.updatedAt - a.updatedAt) : [];

  return (
    <section className="section" aria-labelledby="views-heading">
      <div className="section-head">
        <h2 id="views-heading">{t.views.heading}</h2>
      </div>
      {loading ? <LoadingLine label={t.views.loading} /> : null}
      {error && !data ? <ErrorNotice message={t.views.loadError} /> : null}
      {data && views.length === 0 ? <p className="empty">{t.views.empty}</p> : null}
      {views.length > 0 ? (
        <ul className="view-list">
          {views.map((view) => {
            const isOpen = view.id === openViewId;
            return (
              <li key={view.id} className="view-item">
                <div className="view-head">
                  <div>
                    <p className="view-title">{view.title}</p>
                    <p className="view-meta">
                      <span className="badge">
                        {view.format === "html" ? t.views.formatHtml : t.views.formatMarkdown}
                      </span>
                      <TimeStamp at={view.updatedAt} prefix={t.views.updatedAt} />
                    </p>
                  </div>
                  <button
                    type="button"
                    className="btn btn-quiet"
                    aria-expanded={isOpen}
                    onClick={() => onToggle(isOpen ? null : view.id)}
                    aria-label={`${isOpen ? t.views.close : t.views.open}: ${view.title}`}
                  >
                    {isOpen ? t.views.close : t.views.open}
                  </button>
                </div>
                {isOpen ? <ViewViewer view={view} /> : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
