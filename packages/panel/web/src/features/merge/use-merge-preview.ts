import { useCallback, useEffect, useRef, useState } from "react";
import type { BatchResponse, BatchStep } from "../../api/types.js";
import { useApi } from "../../data/context.js";

export type MergePreviewState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; response: BatchResponse };

/** The first array of a run of equal arrays, so a rebuilt list with the same content is not a change. */
function useSameWhileEqual<T>(value: readonly T[]): readonly T[] {
  const kept = useRef<{ key: string; value: readonly T[] } | null>(null);
  const key = JSON.stringify(value);
  if (kept.current?.key !== key) kept.current = { key, value };
  return kept.current.value;
}

/**
 * What the server says the steps would do, without doing it. It asks again when the steps change (an event
 * unchecked, the status edited) and not when the same steps are built again; the answer to an older ask is dropped.
 */
export function useMergePreview(given: readonly BatchStep[]): {
  state: MergePreviewState;
  retry: () => void;
} {
  const api = useApi();
  const steps = useSameWhileEqual(given);
  const [state, setState] = useState<MergePreviewState>({ status: "idle" });
  const latest = useRef(0);

  const ask = useCallback(() => {
    latest.current += 1;
    const mine = latest.current;
    if (steps.length === 0) {
      setState({ status: "idle" });
      return;
    }
    setState({ status: "loading" });
    api.organizeBatch({ steps: [...steps], dryRun: true }).then(
      (response) => {
        if (mine === latest.current) setState({ status: "ready", response });
      },
      () => {
        if (mine === latest.current) setState({ status: "error" });
      },
    );
  }, [api, steps]);

  useEffect(() => {
    ask();
    return () => {
      latest.current += 1;
    };
  }, [ask]);

  return { state, retry: ask };
}
