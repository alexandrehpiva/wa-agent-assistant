import { t } from "../../i18n/pt-BR.js";
import { PROPOSALS_HREF, useRoute } from "../../routes.js";
import { useProposals } from "./use-proposals.js";

/** A discreet link in the top bar, only while suggestions wait for the owner (or while the owner is reading them). */
export function ProposalsLink() {
  const { data } = useProposals("pending");
  const route = useRoute();
  const count = data?.length ?? 0;
  const here = route.kind === "proposals";
  if (count === 0 && !here) return null;
  return (
    <a
      className="status-link proposals-link"
      href={PROPOSALS_HREF}
      aria-current={here ? "page" : undefined}
      aria-label={count > 0 ? t.proposals.linkCount(count) : undefined}
    >
      {t.proposals.linkLabel}
      {count > 0 ? <span className="count-badge">{count}</span> : null}
    </a>
  );
}
