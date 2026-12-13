import { PANEL_LIMITS } from "@wa-agent/contracts";
import { useId, useMemo, useState } from "react";
import type { BatchStep, PanelEvent, Subject } from "../../api/types.js";
import { useApi, useCache, useChangeFeed, useToastStore } from "../../data/context.js";
import { isOrganizationQuery } from "../../data/keys.js";
import { useUndoToastSeconds } from "../../data/organize-settings.js";
import { t } from "../../i18n/pt-BR.js";
import { InfoNotice } from "../../ui/InfoNotice.js";
import { ErrorNotice, LoadingLine } from "../../ui/Notice.js";
import { leavesScreenStale, messageForCode, organizeErrorMessage } from "../groups/organize-errors.js";
import { MergeEventList } from "./MergeEventList.js";
import { buildMergePlan, destinationAfter, refusedSteps } from "./merge-plan.js";
import { useMergeEvents } from "./use-merge-events.js";
import { useMergePreview } from "./use-merge-preview.js";

const text = t.merge;
const NO_STEPS: BatchStep[] = [];
const NO_EVENTS: PanelEvent[] = [];

interface Props {
  source: Subject;
  destination: Subject;
  /** Closes the window; called once the merge is applied. */
  onApplied: () => void;
  onBack: () => void;
  onCancel: () => void;
}

function Summary({
  source,
  destination,
  plan,
  after,
}: Pick<Props, "source" | "destination"> & {
  plan: ReturnType<typeof buildMergePlan>;
  after: { events: number; pending: number } | null;
}) {
  return (
    <section className="merge-summary" aria-labelledby="merge-summary-heading">
      <h3 id="merge-summary-heading" className="merge-heading">
        {text.willChange}
      </h3>
      <ul className="merge-lines">
        <li>{text.eventsMoving(plan.movedIds.length, destination.title)}</li>
        <li>{text.pendingMoving(plan.movedOpenPending)}</li>
        <li>
          {!plan.redirects
            ? text.sessionsStay(source.title)
            : plan.sessionsToLink.length === 0
              ? text.sessionsNone
              : text.sessionsMoving(plan.sessionsToLink.length, destination.title)}
        </li>
        <li>
          {plan.redirects
            ? text.becomesShortcut(source.title, destination.title)
            : text.partialNotice(source.title, plan.keptCount)}
        </li>
        {after ? <li>{text.afterTotals(destination.title, after.events, after.pending)}</li> : null}
      </ul>
    </section>
  );
}

/**
 * The second part of "Mesclar com outro assunto": reads the messages of the source, asks the server what the merge
 * would do (the preview), lets the owner uncheck messages and edit the final status, and applies. Unchecking any
 * message means the source is not turned into a shortcut, and the screen says so.
 */
export function MergePreview({ source, destination, onApplied, onBack, onCancel }: Props) {
  const statusId = useId();
  const api = useApi();
  const cache = useCache();
  const feed = useChangeFeed();
  const toasts = useToastStore();
  const toastSeconds = useUndoToastSeconds();
  const { state: eventsState, reload } = useMergeEvents(source.id);
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(new Set());
  const [status, setStatus] = useState(destination.status);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const events = eventsState.status === "ready" ? eventsState.events : NO_EVENTS;
  const incomplete = eventsState.status === "ready" && eventsState.incomplete;
  const plan = useMemo(
    () => buildMergePlan({ source, destination, events, excluded, status }),
    [source, destination, events, excluded, status],
  );
  const steps = eventsState.status === "ready" && !incomplete ? plan.steps : NO_STEPS;
  const { state: preview, retry } = useMergePreview(steps);

  const response = preview.status === "ready" ? preview.response : null;
  const refused = refusedSteps(response);
  const after = destinationAfter(response, destination.id);
  const nothingToApply = eventsState.status === "ready" && !incomplete && plan.steps.length === 0;
  const canApply =
    preview.status === "ready" && response?.ok === true && plan.steps.length > 0 && !busy && !incomplete;

  function toggle(eventId: string) {
    setExcluded((current) => {
      const next = new Set(current);
      if (!next.delete(eventId)) next.add(eventId);
      return next;
    });
  }

  function setAll(checked: boolean) {
    setExcluded(checked ? new Set() : new Set(events.map((event) => event.id)));
  }

  async function apply() {
    setBusy(true);
    setError(null);
    try {
      const result = await api.organizeBatch({ steps: plan.steps });
      cache.invalidate(isOrganizationQuery);
      // The same path as a change made elsewhere: the notice with Desfazer comes from the stream, and publishing it
      // here only makes it immediate (a notice that arrives twice shows once).
      if (result.batchId) feed.publish({ type: "organize", batchId: result.batchId });
      const seconds = toastSeconds();
      if (!plan.redirects) {
        toasts.push({ text: text.partialDone(source.title, destination.title), seconds });
      }
      if (source.locked || destination.locked) {
        toasts.push({ text: t.organization.lockedNotice.touched, seconds });
      }
      onApplied();
    } catch (cause) {
      setError(organizeErrorMessage(cause));
      if (leavesScreenStale(cause)) {
        cache.invalidate(isOrganizationQuery);
        reload();
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {source.locked || destination.locked ? <InfoNotice>{text.lockedNotice}</InfoNotice> : null}
      {eventsState.status === "loading" ? <LoadingLine label={text.loadingEvents} /> : null}
      {eventsState.status === "error" ? (
        <ErrorNotice message={text.eventsLoadError} onRetry={reload} />
      ) : null}
      {incomplete ? <ErrorNotice message={text.tooMany} /> : null}
      {eventsState.status === "ready" && !incomplete ? (
        <>
          <Summary source={source} destination={destination} plan={plan} after={after} />
          {plan.redirects ? (
            <div className="field">
              <label className="field-label" htmlFor={statusId}>
                {text.statusLabel(destination.title)}
              </label>
              <textarea
                id={statusId}
                className="input"
                rows={2}
                value={status}
                maxLength={PANEL_LIMITS.subjectStatus}
                aria-describedby={`${statusId}-hint`}
                onChange={(event) => setStatus(event.target.value)}
              />
              <span id={`${statusId}-hint`} className="muted">
                {text.statusHint}
              </span>
            </div>
          ) : null}
          <MergeEventList events={events} excluded={excluded} onToggle={toggle} onAll={setAll} />
        </>
      ) : null}
      {preview.status === "loading" ? <LoadingLine label={text.checking} /> : null}
      {preview.status === "error" ? <ErrorNotice message={text.previewError} onRetry={retry} /> : null}
      {refused.length > 0 ? (
        <div className="notice notice-error" role="alert">
          <div>
            <p className="merge-refused-title">{text.refusedTitle}</p>
            <ul className="merge-lines">
              {refused.map((step) => (
                <li key={step.index}>
                  {step.error ? messageForCode(step.error.code, step.error.details ?? {}) : null}
                </li>
              ))}
            </ul>
          </div>
        </div>
      ) : null}
      {nothingToApply ? <p className="muted">{text.nothingToApply}</p> : null}
      {error ? <ErrorNotice message={error} /> : null}
      <div className="dialog-actions">
        <button type="button" className="btn btn-quiet" onClick={onBack} disabled={busy}>
          {text.back}
        </button>
        <button type="button" className="btn btn-quiet" onClick={onCancel} disabled={busy}>
          {text.cancel}
        </button>
        <button type="button" className="btn btn-primary" disabled={!canApply} onClick={() => void apply()}>
          {busy ? text.applying : text.apply}
        </button>
      </div>
    </>
  );
}
