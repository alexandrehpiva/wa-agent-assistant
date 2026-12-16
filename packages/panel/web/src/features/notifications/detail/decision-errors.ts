import { ApiRequestError, NETWORK_ERROR } from "../../../api/errors.js";
import { t } from "../../../i18n/pt-BR.js";

/** What went wrong with a decision, as the screen reacts to it (what to say, and whether the page must be read again). */
export interface DecisionFailure {
  message: string;
  /** The request is not open any more: answered elsewhere (`answered`) or gone (`gone`); the page is read again and the buttons go. `null` when it may still be decided. */
  closed: "answered" | "gone" | null;
}

const MINUTE = 60;

function waitText(seconds: number): string {
  if (seconds < MINUTE) return `${seconds} s`;
  return `${Math.ceil(seconds / MINUTE)} min`;
}

const numberOf = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? value : 0;

/** The words for a refusal of a decision: the reasons of the daemon's gate, one by one, never the raw error. */
export function decisionFailure(error: unknown): DecisionFailure {
  const text = t.notifications.detail.errors;
  if (!(error instanceof ApiRequestError)) return { message: text.generic, closed: null };
  switch (error.code) {
    case "gate_denied":
      return { message: text.wrongCode(numberOf(error.details.attemptsLeft)), closed: null };
    case "rate_limited": {
      const wait = numberOf(error.details.retryAfterSec);
      return { message: wait > 0 ? text.locked(waitText(wait)) : text.lockedNoWait, closed: null };
    }
    case "already_resolved":
      return { message: text.alreadyResolved, closed: "answered" };
    case "not_found":
      return { message: text.gone, closed: "gone" };
    case "daemon_unavailable":
      return { message: text.daemonDown, closed: null };
    case "invalid_input":
      return { message: text.notHere, closed: null };
    case NETWORK_ERROR:
      return { message: text.offline, closed: null };
    default:
      return { message: text.generic, closed: null };
  }
}
