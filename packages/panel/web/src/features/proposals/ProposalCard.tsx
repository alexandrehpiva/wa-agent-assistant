import { batchResponseSchema, PanelErrorCode } from "@wa-agent/contracts";
import { useState } from "react";
import { ApiRequestError } from "../../api/errors.js";
import type { BatchResponse, Proposal } from "../../api/types.js";
import { useApi, useCache, useChangeFeed } from "../../data/context.js";
import { isOrganizationQuery, isProposalQuery } from "../../data/keys.js";
import { t } from "../../i18n/pt-BR.js";
import { InfoNotice } from "../../ui/InfoNotice.js";
import { ErrorNotice, LoadingLine } from "../../ui/Notice.js";
import { TimeStamp } from "../../ui/TimeStamp.js";
import { leavesScreenStale, messageForCode, organizeErrorMessage } from "../groups/organize-errors.js";
import { stepSentences } from "./describe-step.js";
import { alignPreview, verdictOf } from "./preview-model.js";
import { stepsLostWith, touchesLocked } from "./step-model.js";
import { useEntityLookup } from "./use-proposals.js";

const text = t.proposals;

/** What the owner did with a suggestion on this screen: kept here so the card stays after the lists read again. */
export type Outcome =
  | { kind: "applied"; batchId: string | null; steps: number; notApplied: readonly number[] }
  | { kind: "rejected" };

interface Props {
  proposal: Proposal;
  outcome: Outcome | undefined;
  onOutcome: (proposal: Proposal, outcome: Outcome) => void;
  onSeeChanges: (batchId: string, title: string) => void;
}

type Decision = "applied" | "rejected" | "pending";

const decisionOf = (proposal: Proposal, outcome: Outcome | undefined): Decision =>
  outcome ? outcome.kind : proposal.state;

const actorWord = (proposal: Proposal): string => t.organization.actors[proposal.createdBy];

/** One suggestion of the assistant: why, the steps with a checkbox each, and Aplicar or Recusar. */
export function ProposalCard({ proposal, outcome, onOutcome, onSeeChanges }: Props) {
  const api = useApi();
  const cache = useCache();
  const feed = useChangeFeed();
  const lookup = useEntityLookup(proposal);
  const [left, setLeft] = useState<ReadonlySet<number>>(new Set());
  const [fresh, setFresh] = useState<BatchResponse | null>(null);
  const [busy, setBusy] = useState<"apply" | "reject" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const decision = decisionOf(proposal, outcome);
  const decided = decision !== "pending";
  const { steps } = proposal;
  const sentences = lookup ? stepSentences(steps, lookup) : steps.map(() => "");
  const aligned = alignPreview(fresh ?? proposal.preview, steps.length, left);
  const verdicts = steps.map((_, index) => verdictOf(aligned.get(index), fresh !== null));
  const invalid = new Set(verdicts.flatMap((verdict, index) => (verdict.invalid ? [index] : [])));
  const lost = stepsLostWith(steps, new Set([...left, ...invalid]));
  const skipped = new Set([...left, ...invalid, ...lost]);
  const applying = steps.length - skipped.size;
  // Once applied, the steps that did not run: what the server stored, or what this screen just sent.
  const notApplied: ReadonlySet<number> =
    decision === "applied"
      ? new Set(outcome?.kind === "applied" ? outcome.notApplied : (proposal.skippedSteps ?? []))
      : new Set();
  const touchesLock = steps.some(
    (step, index) => verdicts[index]?.lockMark === true || (lookup ? touchesLocked(step, lookup) : false),
  );

  function toggle(index: number) {
    setLeft((current) => {
      const next = new Set(current);
      if (!next.delete(index)) next.add(index);
      return next;
    });
  }

  async function apply() {
    setBusy("apply");
    setError(null);
    try {
      const result = await api.applyProposal(
        proposal.id,
        [...skipped].sort((a, b) => a - b),
      );
      cache.invalidate((id) => isProposalQuery(id) || isOrganizationQuery(id));
      // The same path as a change made elsewhere: the notice with Desfazer comes from the stream, and publishing it
      // here only makes it immediate (a notice that arrives twice shows once).
      if (result.batchId) feed.publish({ type: "organize", batchId: result.batchId });
      onOutcome(proposal, {
        kind: "applied",
        batchId: result.batchId,
        steps: result.steps.filter((step) => step.status === "applied").length || applying,
        notApplied: [...skipped].sort((a, b) => a - b),
      });
    } catch (cause) {
      if (cause instanceof ApiRequestError && cause.code === PanelErrorCode.ProposalStale) {
        const parsed = batchResponseSchema.safeParse(cause.details.preview);
        if (parsed.success) setFresh(parsed.data);
        setError(messageForCode(cause.code, cause.details));
      } else {
        setError(organizeErrorMessage(cause));
      }
      if (leavesScreenStale(cause)) cache.invalidate((id) => isProposalQuery(id) || isOrganizationQuery(id));
    } finally {
      setBusy(null);
    }
  }

  async function reject() {
    setBusy("reject");
    setError(null);
    try {
      await api.rejectProposal(proposal.id);
      cache.invalidate(isProposalQuery);
      onOutcome(proposal, { kind: "rejected" });
    } catch (cause) {
      setError(organizeErrorMessage(cause));
    } finally {
      setBusy(null);
    }
  }

  const badge =
    decision === "applied"
      ? text.appliedBadge
      : decision === "rejected"
        ? text.rejectedBadge
        : fresh
          ? text.staleBadge
          : null;
  const batchId = outcome?.kind === "applied" ? outcome.batchId : proposal.appliedBatchId;
  const appliedCount =
    outcome?.kind === "applied"
      ? outcome.steps
      : proposal.skippedSteps === undefined
        ? null
        : steps.length - proposal.skippedSteps.length;

  return (
    <li className="proposal-card" data-decision={decision} aria-label={proposal.title}>
      <header className="proposal-head">
        <p className="proposal-by">
          {text.by(actorWord(proposal))} <TimeStamp at={proposal.createdAt} />
        </p>
        {badge ? <span className="badge">{badge}</span> : null}
      </header>
      <h3 className="proposal-title">{proposal.title}</h3>
      <p className="proposal-why">
        <strong>{text.why}: </strong>
        {proposal.explanation}
      </p>

      {fresh && !decided ? (
        <div className="proposal-stale" role="note">
          <p className="undo-blocked-title">{text.staleTitle}</p>
          <p>{text.staleBody}</p>
        </div>
      ) : null}

      <h4 className="merge-heading">{text.stepsHeading}</h4>
      {lookup === null ? <LoadingLine label={text.loadingSteps} /> : null}
      <ol className="proposal-steps" hidden={lookup === null}>
        {steps.map((step, index) => {
          const verdict = verdicts[index];
          const isLeft = left.has(index);
          const dependsOnLeft = lost.has(index);
          const invalidStep = verdict?.invalid ?? null;
          const marked = verdict?.lockMark === true || (lookup !== null && touchesLocked(step, lookup));
          const key = `${index}:${step.tool}`;
          const sentence = sentences[index] ?? "";
          return (
            <li
              key={key}
              className="proposal-step"
              data-skipped={decided ? notApplied.has(index) : skipped.has(index)}
            >
              {decided ? (
                <span className="proposal-step-text">{sentence}</span>
              ) : (
                <label className="proposal-step-check">
                  <input
                    type="checkbox"
                    checked={!skipped.has(index)}
                    disabled={busy !== null || invalidStep !== null || dependsOnLeft}
                    onChange={() => toggle(index)}
                  />
                  <span className="proposal-step-text">{sentence}</span>
                </label>
              )}
              {decided && notApplied.has(index) ? <span className="badge">{text.stepNotApplied}</span> : null}
              {marked ? <span className="badge">{text.lockedStep}</span> : null}
              {!decided && invalidStep?.error ? (
                <span className="proposal-step-note">
                  {text.stepNoLongerValid(
                    messageForCode(invalidStep.error.code, invalidStep.error.details ?? {}),
                  )}
                </span>
              ) : null}
              {!decided && invalidStep && !invalidStep.error ? (
                <span className="proposal-step-note">{text.stepNoLongerValid(text.stepSkipped)}</span>
              ) : null}
              {!decided && dependsOnLeft && !isLeft && invalidStep === null ? (
                <span className="proposal-step-note">{text.dependsStep}</span>
              ) : null}
            </li>
          );
        })}
      </ol>

      {touchesLock && !decided ? <InfoNotice>{text.lockedCard}</InfoNotice> : null}
      {decision === "pending" && applying === 0 ? <p className="muted">{text.noneChecked}</p> : null}
      {decision === "applied" ? (
        <p className="proposal-outcome">
          {appliedCount === null ? text.appliedLineUnknown : text.appliedLine(appliedCount)}{" "}
          {batchId ? (
            <button
              type="button"
              className="btn btn-quiet"
              onClick={() => onSeeChanges(batchId, proposal.title)}
            >
              {text.seeChanges}
            </button>
          ) : null}
        </p>
      ) : null}
      {decision === "rejected" ? <p className="proposal-outcome">{text.rejectedLine}</p> : null}
      {error ? <ErrorNotice message={error} /> : null}
      {decision === "pending" ? (
        <div className="dialog-actions">
          <button type="button" className="btn" disabled={busy !== null} onClick={() => void reject()}>
            {busy === "reject" ? text.rejecting : text.reject}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy !== null || applying === 0}
            onClick={() => void apply()}
          >
            {busy === "apply" ? text.applying : text.apply}
          </button>
        </div>
      ) : null}
    </li>
  );
}
