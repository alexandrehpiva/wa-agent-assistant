import { useCallback, useState } from "react";
import type { PanelEvent } from "../../api/types.js";
import { useToastStore } from "../../data/context.js";
import { useUndoToastSeconds } from "../../data/organize-settings.js";
import { t } from "../../i18n/pt-BR.js";
import { Dialog } from "../../ui/Dialog.js";
import { useOrganize } from "../groups/use-organize.js";
import type { StatusOutcome } from "../subject/use-event-actions.js";

interface Options {
  onResolve: (event: PanelEvent) => Promise<StatusOutcome>;
  onReopen: (event: PanelEvent) => Promise<StatusOutcome>;
  /** Called after the owner confirmed and the item was marked done (so a sheet about it can close). */
  onDone?: (event: PanelEvent) => void;
}

/**
 * Marking a pending item as done is a small, quiet act: it asks first and offers "Desfazer" afterwards (the same
 * undo of the organization history). Reopening goes straight through and also offers it. `dialog` is the
 * confirmation to render next to the screen; `confirming` tells that it is showing.
 */
export function usePendingDone({ onResolve, onReopen, onDone }: Options) {
  const toasts = useToastStore();
  const toastSeconds = useUndoToastSeconds();
  const organize = useOrganize();
  const [asked, setAsked] = useState<PanelEvent | null>(null);

  const offerUndo = useCallback(
    (text: string, changeId: string | null) => {
      toasts.push({
        text,
        seconds: toastSeconds(),
        action: changeId
          ? {
              label: t.pending.undo,
              run: () => {
                void organize.undo({ changeId }).then((result) => {
                  toasts.push(
                    result.ok
                      ? { text: t.organization.toast.undone, seconds: toastSeconds() }
                      : { text: result.message, tone: "error", seconds: toastSeconds() },
                  );
                });
              },
            }
          : undefined,
      });
    },
    [organize, toastSeconds, toasts],
  );

  const request = useCallback((event: PanelEvent) => setAsked(event), []);

  const reopen = useCallback(
    async (event: PanelEvent) => {
      const outcome = await onReopen(event);
      if (outcome.ok) offerUndo(t.pending.reopened, outcome.changeId);
    },
    [offerUndo, onReopen],
  );

  async function confirm(event: PanelEvent) {
    setAsked(null);
    const outcome = await onResolve(event);
    if (!outcome.ok) return;
    offerUndo(t.pending.markedDone, outcome.changeId);
    onDone?.(event);
  }

  const dialog = asked?.pending ? (
    <Dialog title={t.pending.confirmTitle} onClose={() => setAsked(null)}>
      <p className="dialog-lead">{t.pending.confirmBody(asked.pending.title)}</p>
      <div className="dialog-actions">
        <button type="button" className="btn btn-quiet" data-autofocus onClick={() => setAsked(null)}>
          {t.pending.confirmCancel}
        </button>
        <button type="button" className="btn btn-primary" onClick={() => void confirm(asked)}>
          {t.pending.markDone}
        </button>
      </div>
    </Dialog>
  ) : null;

  return { request, reopen, dialog, confirming: asked !== null };
}
