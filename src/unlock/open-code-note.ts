import { t } from "../i18n/index.js";

/**
 * Note for the model when an authenticator code request is already open. It goes in the result of the
 * `wa_unlock_*` tools and of session creation, so the model does not contradict the notice the daemon already
 * sent the owner (for example, saying "the bypass failed" five seconds after the code was requested).
 */
export function openCodeRequestNote(): string {
  return t("unlockSecrets.openCodeNote.note");
}

/** Attaches the note to the result when a request is open; with none, returns the result itself. */
export function withOpenCodeNote<T extends object>(result: T, pending: boolean): T & { ownerNote?: string } {
  return pending ? { ...result, ownerNote: openCodeRequestNote() } : result;
}
