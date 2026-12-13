import { useSyncExternalStore } from "react";

/** `section` is the id the screen knows (`limits`, `history`, ...); an unknown one shows nothing. */
export type SettingsRoute = { kind: "settings"; section: string | null };
export type Route = { kind: "home" } | { kind: "none" } | { kind: "subject"; id: string } | SettingsRoute;

const SUBJECT_PREFIX = "#/assunto/";
const UNPLACED_HASH = "#/sem-assunto";

export const subjectHref = (id: string) => `${SUBJECT_PREFIX}${encodeURIComponent(id)}`;
export const UNPLACED_HREF = UNPLACED_HASH;
export const HOME_HREF = "#/";

const SETTINGS_PREFIX = "#/configuracoes";
export const SETTINGS_HREF = SETTINGS_PREFIX;
export const settingsSectionHref = (section: string) => `${SETTINGS_PREFIX}/${encodeURIComponent(section)}`;

export function parseRoute(hash: string): Route {
  if (hash === SETTINGS_PREFIX) return { kind: "settings", section: null };
  if (hash.startsWith(`${SETTINGS_PREFIX}/`)) {
    return { kind: "settings", section: decodeURIComponent(hash.slice(SETTINGS_PREFIX.length + 1)) };
  }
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
