import { useCallback } from "react";
import type { GroupListState } from "../../api/client.js";
import type { GroupView } from "../../api/types.js";
import { useApi } from "../../data/context.js";
import { queryKeys } from "../../data/keys.js";
import { useQuery } from "../../data/use-query.js";
import { sortGroups } from "./group-order.js";

/** Folders of one state in the order of the list. `enabled: false` leaves the query alone (nothing is fetched). */
export function useGroups(state: GroupListState, enabled = true) {
  const api = useApi();
  const fetcher = useCallback(async () => sortGroups<GroupView>(await api.listGroups(state)), [api, state]);
  return useQuery(enabled ? queryKeys.groups(state) : null, fetcher);
}
