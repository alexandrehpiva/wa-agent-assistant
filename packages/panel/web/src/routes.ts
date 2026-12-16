import { useSyncExternalStore } from "react";

/** `section` is the id the screen knows (`limits`, `history`, ...); an unknown one shows nothing. */
export type SettingsRoute = { kind: "settings"; section: string | null };
/** `from` is set when the owner was taken to this subject from a merged one (a link that now points elsewhere). */
export type Route =
  | { kind: "home" }
  | { kind: "none" }
  | { kind: "subject"; id: string; from?: string }
  | { kind: "health" }
  | { kind: "proposals" }
  /** The detail page of a notification of the bell, by the id the bell lists it under. */
  | { kind: "notification"; id: string }
  | SettingsRoute;

const SUBJECT_PREFIX = "#/assunto/";
const FROM_PARAM = "de";
const UNPLACED_HASH = "#/sem-assunto";
const HEALTH_HASH = "#/saude";
const PROPOSALS_HASH = "#/sugestoes";

export const subjectHref = (id: string, from?: string) =>
  `${SUBJECT_PREFIX}${encodeURIComponent(id)}${from ? `?${FROM_PARAM}=${encodeURIComponent(from)}` : ""}`;
const NOTIFICATION_PREFIX = "#/notificacao/";
export const notificationHref = (id: string) => `${NOTIFICATION_PREFIX}${encodeURIComponent(id)}`;
export const UNPLACED_HREF = UNPLACED_HASH;
export const HOME_HREF = "#/";
export const HEALTH_HREF = HEALTH_HASH;
export const PROPOSALS_HREF = PROPOSALS_HASH;

const SETTINGS_PREFIX = "#/configuracoes";
export const SETTINGS_HREF = SETTINGS_PREFIX;
export const settingsSectionHref = (section: string) => `${SETTINGS_PREFIX}/${encodeURIComponent(section)}`;

export function parseRoute(hash: string): Route {
  if (hash === SETTINGS_PREFIX) return { kind: "settings", section: null };
  if (hash.startsWith(`${SETTINGS_PREFIX}/`)) {
    return { kind: "settings", section: decodeURIComponent(hash.slice(SETTINGS_PREFIX.length + 1)) };
  }
  if (hash === UNPLACED_HASH) return { kind: "none" };
  if (hash === HEALTH_HASH) return { kind: "health" };
  if (hash === PROPOSALS_HASH) return { kind: "proposals" };
  if (hash.startsWith(NOTIFICATION_PREFIX) && hash.length > NOTIFICATION_PREFIX.length) {
    try {
      return { kind: "notification", id: decodeURIComponent(hash.slice(NOTIFICATION_PREFIX.length)) };
    } catch {
      return { kind: "home" };
    }
  }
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
