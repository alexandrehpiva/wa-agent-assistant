import { settingEntry } from "@wa-agent/contracts";
import { useCallback, useRef } from "react";
import { useApi } from "./context.js";
import { queryKeys } from "./keys.js";
import { useQuery } from "./use-query.js";

const UNDO_TOAST_KEY = "panel.undoToastSeconds";
const FALLBACK_SECONDS = 10;

/** What the registry of the contract says the notice lasts when the owner has not changed it. */
export const DEFAULT_UNDO_TOAST_SECONDS: number = (() => {
  const fallback = settingEntry(UNDO_TOAST_KEY)?.default;
  return typeof fallback === "number" ? fallback : FALLBACK_SECONDS;
})();

/**
 * How long the "Desfazer" notice stays on screen: the value the owner saved in Settings, read from the panel's own
 * light route (it does not need the assistant). Until it is read, or when reading fails, the default of the registry.
 * The function returned keeps its identity, so effects that use it do not start over when the value changes.
 */
export function useUndoToastSeconds(): () => number {
  const api = useApi();
  const fetcher = useCallback(() => api.getPanelSettings(), [api]);
  const { data } = useQuery(queryKeys.panelSettings, fetcher);
  const seconds = data?.undoToastSeconds ?? DEFAULT_UNDO_TOAST_SECONDS;
  const latest = useRef(seconds);
  latest.current = seconds;
  return useCallback(() => latest.current, []);
}
