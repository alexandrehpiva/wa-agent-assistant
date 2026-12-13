import { useSyncExternalStore } from "react";

/** `from` is set when the owner was taken to this subject from a merged one (a link that now points elsewhere). */
export type Route = { kind: "home" } | { kind: "none" } | { kind: "subject"; id: string; from?: string };

const SUBJECT_PREFIX = "#/assunto/";
const FROM_PARAM = "de";
const UNPLACED_HASH = "#/sem-assunto";

export const subjectHref = (id: string, from?: string) =>
  `${SUBJECT_PREFIX}${encodeURIComponent(id)}${from ? `?${FROM_PARAM}=${encodeURIComponent(from)}` : ""}`;
export const UNPLACED_HREF = UNPLACED_HASH;
export const HOME_HREF = "#/";

export function parseRoute(hash: string): Route {
  if (hash === UNPLACED_HASH) return { kind: "none" };
  if (hash.startsWith(SUBJECT_PREFIX) && hash.length > SUBJECT_PREFIX.length) {
    const rest = hash.slice(SUBJECT_PREFIX.length);
    const queryAt = rest.indexOf("?");
    const id = decodeURIComponent(queryAt < 0 ? rest : rest.slice(0, queryAt));
    const from = queryAt < 0 ? null : new URLSearchParams(rest.slice(queryAt + 1)).get(FROM_PARAM);
    return from ? { kind: "subject", id, from } : { kind: "subject", id };
  }
  return { kind: "home" };
}

function subscribe(listener: () => void): () => void {
  window.addEventListener("hashchange", listener);
  return () => window.removeEventListener("hashchange", listener);
}

const getHash = () => window.location.hash;

/** The selected subject lives in the URL hash, so reload and the back button keep working. */
export function useRoute(): Route {
  const hash = useSyncExternalStore(subscribe, getHash);
  return parseRoute(hash);
}
