import { ChangeOp, OrganizeActor } from "@wa-agent/contracts";
import { useEffect, useRef } from "react";
import type { ApiClient } from "../../api/client.js";
import type { Change, ChangeView } from "../../api/types.js";
import { useApi, useCache, useChangeFeed, useToastStore } from "../../data/context.js";
import { undoToastSeconds } from "../../data/organize-settings.js";
import { t } from "../../i18n/pt-BR.js";
import { ToastRegion } from "../../ui/ToastRegion.js";
import { describeBatch } from "./describe-change.js";
import { loadTitles } from "./titles.js";
import { useOrganize } from "./use-organize.js";

type OrganizeNotice = Extract<Change, { type: "organize" }>;

/** A notice that names a lone change finds it among the newest ones: the route has no filter by change id. */
const RECENT_CHANGES = 20;
const BATCH_CHANGES = 200;

/** Resolving or reopening a pending item happens all day long; it is not a reorganization worth a notice. */
const QUIET_OPS: ReadonlySet<string> = new Set([ChangeOp.PendingResolve, ChangeOp.PendingReopen]);

async function changesOfNotice(api: ApiClient, notice: OrganizeNotice): Promise<ChangeView[]> {
  if (notice.batchId) {
    return api.listChanges({ batchId: notice.batchId, includeUndone: true, limit: BATCH_CHANGES });
  }
  const recent = await api.listChanges({ includeUndone: true, limit: RECENT_CHANGES });
  return recent.filter((change) => change.id === notice.changeId);
}

/**
 * Shows "<autor> fez X" with "Desfazer" for what the owner and the assistant organize, from the `organize` notices
 * of the live stream (so it appears whoever made the change, on every open screen). Renders the notices.
 */
export function OrganizeToasts() {
  const api = useApi();
  const cache = useCache();
  const feed = useChangeFeed();
  const toasts = useToastStore();
  const organize = useOrganize();
  const undoRef = useRef(organize.undo);
  undoRef.current = organize.undo;

  useEffect(() => {
    const seen = new Set<string>();

    async function announce(notice: OrganizeNotice) {
      const key = notice.batchId ? `batch:${notice.batchId}` : `change:${notice.changeId}`;
      if (seen.has(key)) return;
      seen.add(key);

      let changes: ChangeView[];
      try {
        changes = await changesOfNotice(api, notice);
      } catch {
        return;
      }
      const shown = changes.filter(
        (change) => change.actor !== OrganizeActor.Classifier && !QUIET_OPS.has(change.op),
      );
      const [first] = shown;
      if (!first || shown.every((change) => change.undone)) return;

      const undoes = shown.every((change) => change.op === ChangeOp.Undo);
      // The owner's own undo already answered on screen; one made by someone else is worth a line.
      if (undoes && first.actor === OrganizeActor.Owner) return;

      const titles = await loadTitles(api, cache, shown);
      const actor = t.organization.actors[first.actor];
      const target = notice.batchId ? { batchId: notice.batchId } : { changeId: first.id };
      const seconds = undoToastSeconds();
      toasts.push({
        text: t.organization.toast.sentence(actor, describeBatch(shown, titles)),
        seconds,
        action: undoes
          ? undefined
          : {
              label: t.organization.toast.undo,
              run: () => {
                void undoRef
                  .current(target)
                  .then((result) =>
                    toasts.push(
                      result.ok
                        ? { text: t.organization.toast.undone, seconds }
                        : { text: result.message, tone: "error", seconds },
                    ),
                  );
              },
            },
      });
    }

    return feed.subscribe((change) => {
      if (change.type === "organize") void announce(change);
    });
  }, [api, cache, feed, toasts]);

  return <ToastRegion store={toasts} />;
}
