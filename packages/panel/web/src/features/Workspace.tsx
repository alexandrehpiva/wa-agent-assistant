import { ApiRequestError } from "../api/errors.js";
import { useCache } from "../data/context.js";
import { queryKeys } from "../data/keys.js";
import { t } from "../i18n/pt-BR.js";
import { HOME_HREF, type Route } from "../routes.js";
import { ErrorNotice, LoadingLine } from "../ui/Notice.js";
import { Composer } from "./composer/Composer.js";
import { DutyHealth } from "./health/DutyHealth.js";
import { SubjectPanel } from "./subject/SubjectPanel.js";
import { useSubject } from "./subjects/use-subjects.js";

function BackLink() {
  return (
    <a className="back-link" href={HOME_HREF}>
      {t.workspace.back}
    </a>
  );
}

function SubjectWorkspace({ id }: { id: string }) {
  const cache = useCache();
  const { data, error, loading } = useSubject(id);
  const missing = error instanceof ApiRequestError && error.code === "not_found";
  return (
    <>
      <div className="workspace-scroll">
        <BackLink />
        {loading ? <LoadingLine label={t.workspace.loading} /> : null}
        {error && !data ? (
          <ErrorNotice
            message={missing ? t.workspace.notFound : t.workspace.loadError}
            onRetry={missing ? undefined : () => cache.refetch(queryKeys.subject(id))}
          />
        ) : null}
        {data ? <SubjectPanel key={id} subject={data} /> : null}
      </div>
      <Composer key={id} subject={data ? { id: data.id, title: data.title } : null} />
    </>
  );
}

export function Workspace({ route }: { route: Route }) {
  if (route.kind === "health") {
    return (
      <div className="workspace-scroll">
        <BackLink />
        <DutyHealth />
      </div>
    );
  }
  if (route.kind === "subject") return <SubjectWorkspace key={route.id} id={route.id} />;
  return (
    <>
      <div className="workspace-scroll">
        <BackLink />
        {route.kind === "none" ? (
          <SubjectPanel subject={null} />
        ) : (
          <div className="blank">
            <h2>{t.workspace.pickSubject}</h2>
            <p>{t.workspace.pickSubjectHint}</p>
          </div>
        )}
      </div>
      <Composer subject={null} />
    </>
  );
}
