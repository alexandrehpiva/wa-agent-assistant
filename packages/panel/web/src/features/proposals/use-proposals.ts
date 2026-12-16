import { useCallback, useEffect, useState } from "react";
import type { Proposal, ProposalState } from "../../api/types.js";
import { useApi, useCache } from "../../data/context.js";
import { queryKeys } from "../../data/keys.js";
import { useQuery } from "../../data/use-query.js";
import { type EntityLookup, loadEntities } from "../groups/titles.js";
import { idsOfSteps } from "./step-model.js";

/** The suggestions of one state, newest first. A bus notice about a suggestion reads them again. */
export function useProposals(state: ProposalState) {
  const api = useApi();
  const fetcher = useCallback(
    async () => [...(await api.listProposals(state))].sort((a, b) => b.createdAt - a.createdAt),
    [api, state],
  );
  return useQuery(queryKeys.proposals(state), fetcher);
}

/** The suggestions already decided (applied or refused), the latest decision first. */
export function useDecidedProposals() {
  const applied = useProposals("applied");
  const rejected = useProposals("rejected");
  const data =
    applied.data === undefined && rejected.data === undefined
      ? undefined
      : [...(applied.data ?? []), ...(rejected.data ?? [])].sort(
          (a, b) => (b.decidedAt ?? b.createdAt) - (a.decidedAt ?? a.createdAt),
        );
  return {
    data,
    loading: applied.loading || rejected.loading,
    error: Boolean((applied.error && !applied.data) || (rejected.error && !rejected.data)),
  };
}

/** The titles and locks of what a suggestion names, once found. `null` until then (the sentences wait for it). */
export function useEntityLookup(proposal: Proposal): EntityLookup | null {
  const api = useApi();
  const cache = useCache();
  const [lookup, setLookup] = useState<EntityLookup | null>(null);
  const { steps } = proposal;

  useEffect(() => {
    let current = true;
    void loadEntities(api, cache, idsOfSteps(steps), true).then((found) => {
      if (current) setLookup(found);
    });
    return () => {
      current = false;
    };
  }, [api, cache, steps]);

  return lookup;
}
