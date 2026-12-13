import { useCallback } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { View } from "../../api/types.js";
import { useApi } from "../../data/context.js";
import { queryKeys } from "../../data/keys.js";
import { useQuery } from "../../data/use-query.js";
import { t } from "../../i18n/pt-BR.js";
import { ErrorNotice, LoadingLine } from "../../ui/Notice.js";

/** Scripts run only inside an opaque origin: no allow-same-origin, so the frame cannot reach the panel or its cookie. */
const FRAME_SANDBOX = "allow-scripts";

const markdownComponents = {
  a: ({ href, children }: { href?: string; children?: React.ReactNode }) => (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  ),
};

function MarkdownBody({ viewId }: { viewId: string }) {
  const api = useApi();
  const fetcher = useCallback(() => api.getView(viewId), [api, viewId]);
  const { data, error, loading } = useQuery(queryKeys.view(viewId), fetcher);
  if (loading) return <LoadingLine label={t.views.loading} />;
  if (!data) return <ErrorNotice message={t.views.bodyError} />;
  return (
    <div className="markdown">
      <Markdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
        {data.body}
      </Markdown>
      {error ? <ErrorNotice message={t.views.bodyError} /> : null}
    </div>
  );
}

export function ViewViewer({ view }: { view: View }) {
  if (view.format === "html") {
    return (
      <iframe
        className="view-frame"
        title={t.views.frameTitle(view.title)}
        src={`/views/${encodeURIComponent(view.id)}/frame`}
        sandbox={FRAME_SANDBOX}
      />
    );
  }
  return <MarkdownBody viewId={view.id} />;
}
