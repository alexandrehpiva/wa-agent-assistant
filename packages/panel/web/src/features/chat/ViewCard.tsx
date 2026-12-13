import type { ViewCard as ViewCardData } from "@wa-agent/contracts";
import { useCallback, useState } from "react";
import { useApi } from "../../data/context.js";
import { queryKeys } from "../../data/keys.js";
import { useQuery } from "../../data/use-query.js";
import { t } from "../../i18n/pt-BR.js";
import { Dialog } from "../../ui/Dialog.js";
import { ErrorNotice, LoadingLine } from "../../ui/Notice.js";
import { ViewViewer } from "../subject/ViewViewer.js";

function OpenedView({ viewId }: { viewId: string }) {
  const api = useApi();
  const fetcher = useCallback(() => api.getView(viewId), [api, viewId]);
  const { data, loading } = useQuery(queryKeys.view(viewId), fetcher);
  if (loading) return <LoadingLine label={t.views.loading} />;
  if (!data) return <ErrorNotice message={t.views.bodyError} />;
  return <ViewViewer view={data} />;
}

/** The report the assistant published: a card that opens it in the isolated frame the subject screen already uses. */
export function ViewCard({ card }: { card: ViewCardData }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="chat-card chat-card-view">
      <p className="chat-card-title">{card.title}</p>
      <button
        type="button"
        className="btn btn-primary chat-card-button"
        aria-label={t.chat.view.openNamed(card.title)}
        onClick={() => setOpen(true)}
      >
        {t.chat.view.open}
      </button>
      {open ? (
        <Dialog title={card.title} variant="sheet" onClose={() => setOpen(false)}>
          <OpenedView viewId={card.viewId} />
          <div className="dialog-actions">
            <button type="button" className="btn" onClick={() => setOpen(false)}>
              {t.chat.view.close}
            </button>
          </div>
        </Dialog>
      ) : null}
    </div>
  );
}
