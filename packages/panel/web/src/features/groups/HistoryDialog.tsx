import { useMemo, useState } from "react";
import { t } from "../../i18n/pt-BR.js";
import { Dialog } from "../../ui/Dialog.js";
import { ErrorNotice, LoadingLine } from "../../ui/Notice.js";
import { ChangeCard } from "./ChangeCard.js";
import { cardIdOf, groupChanges } from "./history-model.js";
import { HISTORY_PAGE, type HistoryScope, useChanges, useTitles } from "./use-history.js";
import { useOrganize } from "./use-organize.js";

const text = t.organization.history;

interface Props {
  scope: HistoryScope;
  /** Title of the subject or folder, for the window heading. */
  name: string;
  onClose: () => void;
}

/** What changed in a subject or a folder, newest first, with who did it and why, and "Desfazer". */
export function HistoryDialog({ scope, name, onClose }: Props) {
  const organize = useOrganize();
  const [limit, setLimit] = useState(HISTORY_PAGE);
  const { data, error, loading } = useChanges(scope, limit);
  const titles = useTitles(data);
  const groups = useMemo(() => groupChanges(data ?? []), [data]);

  function jump(changeId: string): boolean {
    const id = cardIdOf(groups, changeId);
    const card = id ? document.getElementById(id) : null;
    card?.focus();
    card?.scrollIntoView?.({ block: "nearest" });
    return card !== null;
  }

  const title =
    scope.kind === "subject"
      ? text.subjectTitle(name)
      : scope.kind === "group"
        ? text.folderTitle(name)
        : text.batchTitle(name);
  return (
    <Dialog title={title} onClose={onClose}>
      {loading ? <LoadingLine label={text.loading} /> : null}
      {error && !data ? <ErrorNotice message={text.loadError} /> : null}
      {data && groups.length === 0 ? <p className="empty">{text.empty}</p> : null}
      {groups.length > 0 ? (
        <ol className="history">
          {groups.map((group) => (
            <ChangeCard
              key={group.key}
              id={`change-card-${group.key}`}
              group={group}
              all={data ?? []}
              titles={titles}
              organize={organize}
              onJump={jump}
            />
          ))}
        </ol>
      ) : null}
      {data && data.length >= limit ? (
        <button type="button" className="btn btn-quiet" onClick={() => setLimit(limit + HISTORY_PAGE)}>
          {text.loadMore}
        </button>
      ) : null}
      <div className="dialog-actions">
        <button type="button" className="btn" onClick={onClose}>
          {text.close}
        </button>
      </div>
    </Dialog>
  );
}
