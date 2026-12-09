/**
 * Note for the model when an authenticator code request is already open. It goes in the result of the
 * `wa_unlock_*` tools and of session creation, so the model does not contradict the notice the daemon already
 * sent the owner (for example, saying "the bypass failed" five seconds after the code was requested).
 */
export const OPEN_CODE_REQUEST_NOTE =
  "The owner was already asked for the authenticator code by the daemon, so the bypass is waiting for him. Do not tell him it failed or was refused, do not ask him to repeat anything and do not open another request; at most say the code request is open.";

/** Attaches the note to the result when a request is open; with none, returns the result itself. */
export function withOpenCodeNote<T extends object>(result: T, pending: boolean): T & { ownerNote?: string } {
  return pending ? { ...result, ownerNote: OPEN_CODE_REQUEST_NOTE } : result;
}
