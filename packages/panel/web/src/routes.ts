import { useSyncExternalStore } from "react";

export type Route = { kind: "home" } | { kind: "none" } | { kind: "subject"; id: string };

const SUBJECT_PREFIX = "#/assunto/";
const UNPLACED_HASH = "#/sem-assunto";

export const subjectHref = (id: string) => `${SUBJECT_PREFIX}${encodeURIComponent(id)}`;
export const UNPLACED_HREF = UNPLACED_HASH;
export const HOME_HREF = "#/";

export function parseRoute(hash: string): Route {
  if (hash === UNPLACED_HASH) return { kind: "none" };
  if (hash.startsWith(SUBJECT_PREFIX) && hash.length > SUBJECT_PREFIX.length) {
    return { kind: "subject", id: decodeURIComponent(hash.slice(SUBJECT_PREFIX.length)) };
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
