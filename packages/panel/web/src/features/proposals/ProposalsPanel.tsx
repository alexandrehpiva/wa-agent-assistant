import { useState } from "react";
import type { Proposal } from "../../api/types.js";
import { t } from "../../i18n/pt-BR.js";
import { ErrorNotice, LoadingLine } from "../../ui/Notice.js";
import { OrganizeDialog } from "../groups/OrganizeDialog.js";
import { useOrganizeDialog } from "../groups/use-organize-dialog.js";
import { type Outcome, ProposalCard } from "./ProposalCard.js";
import { useDecidedProposals, useProposals } from "./use-proposals.js";

const text = t.proposals;

type Tab = "pending" | "decided";

/** The suggestions of the assistant: the ones waiting for the owner, and the ones already decided. */
export function ProposalsPanel() {
  const [tab, setTab] = useState<Tab>("pending");
  const pending = useProposals("pending");
  const decided = useDecidedProposals();
  const dialog = useOrganizeDialog();
  // What the owner decided on this screen stays visible until they leave it, even after the lists read again.
  const [outcomes, setOutcomes] = useState<ReadonlyMap<string, { proposal: Proposal; outcome: Outcome }>>(
    new Map(),
  );

  function remember(proposal: Proposal, outcome: Outcome) {
    setOutcomes((current) => new Map(current).set(proposal.id, { proposal, outcome }));
  }

  const waiting = [
    ...(pending.data ?? []).filter((proposal) => !outcomes.has(proposal.id)),
    ...[...outcomes.values()].map((entry) => entry.proposal),
  ].sort((a, b) => b.createdAt - a.createdAt);

  const list =
    tab === "pending" ? waiting : (decided.data ?? []).filter((proposal) => !outcomes.has(proposal.id));
  const source = tab === "pending" ? pending : decided;
  const failed = tab === "pending" ? Boolean(pending.error && !pending.data) : decided.error;

  return (
    <section className="proposals" aria-labelledby="proposals-heading">
      <h2 id="proposals-heading">{text.heading}</h2>
      <p className="muted">{text.intro}</p>
      <fieldset className="segmented">
        <legend className="sr-only">{text.tabsLabel}</legend>
        <button type="button" aria-pressed={tab === "pending"} onClick={() => setTab("pending")}>
          {text.tabPending}
        </button>
        <button type="button" aria-pressed={tab === "decided"} onClick={() => setTab("decided")}>
          {text.tabDecided}
        </button>
      </fieldset>
      {source.loading && list.length === 0 ? <LoadingLine label={text.loading} /> : null}
      {failed ? <ErrorNotice message={text.loadError} /> : null}
      {!source.loading && !failed && list.length === 0 ? (
        <p className="empty">{tab === "pending" ? text.emptyPending : text.emptyDecided}</p>
      ) : null}
      {list.length > 0 ? (
        <ul className="proposal-list">
          {list.map((proposal) => (
            <ProposalCard
              key={proposal.id}
              proposal={outcomes.get(proposal.id)?.proposal ?? proposal}
              outcome={outcomes.get(proposal.id)?.outcome}
              onOutcome={remember}
              onSeeChanges={(batchId, name) => dialog.open({ kind: "batch-history", batchId, name })}
            />
          ))}
        </ul>
      ) : null}
      <OrganizeDialog request={dialog.request} onClose={dialog.close} />
    </section>
  );
}
