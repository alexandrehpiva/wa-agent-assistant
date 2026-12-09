/**
 * Failure classes of the permission step and the text the MODEL reads for each one.
 *
 * Rules for the texts: (1) each class has its own text, so the owner and the log can tell what happened;
 * (2) no text claims the action was or was not performed (the permission step does not know), they only say
 * what happened to the permission step and tell the model to report that to the owner; (3) no content: no
 * tool input, no summary, no code, no token.
 */
import { t } from "../../i18n/index.js";

/** Failures seen by the `wa-perm` client or the daemon route before/outside the owner's decision. */
export const PERM_FAILURE = {
  /** No daemon is answering on the socket. */
  daemonUnreachable: "daemon_unreachable",
  /** The run token was refused (run ended or token revoked). */
  tokenRevoked: "token_revoked",
  /** The request failed format validation. */
  payloadInvalid: "payload_invalid",
  /** The daemon hook (`tool_use` wait, delegated session, service) failed. */
  hookFailed: "hook_failed",
  /** The client gave up waiting for the daemon's answer. */
  waitTimeout: "wait_timeout",
  /** Any other failure. */
  other: "other",
} as const;
export type PermFailureClass = (typeof PERM_FAILURE)[keyof typeof PERM_FAILURE];
export const PERM_FAILURE_CLASSES: readonly PermFailureClass[] = Object.values(PERM_FAILURE);

/** Outcomes of a request that was already created (the owner was, or should have been, asked). */
export const APPROVAL_END = {
  expired: "expired",
  cancelledByCaller: "cancelled_by_caller",
  sendFailed: "send_failed",
  daemonRestarted: "daemon_restarted",
  runEnded: "run_ended",
  cancelled: "cancelled",
} as const;
export type ApprovalEndClass = (typeof APPROVAL_END)[keyof typeof APPROVAL_END];

/** The shared closing sentence, after the situation sentence, in the current language. */
function withNeutral(situation: string): string {
  return `${situation} ${t("approvalsCards.permFailures.neutral")}`;
}

// Each text is read when accessed, so it follows the current language.
export const PERM_FAILURE_TEXT: Readonly<Record<PermFailureClass, string>> = {
  get daemon_unreachable() {
    return withNeutral(t("approvalsCards.permFailures.daemonUnreachable"));
  },
  get token_revoked() {
    return withNeutral(t("approvalsCards.permFailures.tokenRevoked"));
  },
  get payload_invalid() {
    return withNeutral(t("approvalsCards.permFailures.payloadInvalid"));
  },
  get hook_failed() {
    return withNeutral(t("approvalsCards.permFailures.hookFailed"));
  },
  get wait_timeout() {
    return withNeutral(t("approvalsCards.permFailures.waitTimeout"));
  },
  get other() {
    return withNeutral(t("approvalsCards.permFailures.unexpected"));
  },
};

export const APPROVAL_END_TEXT: Readonly<Record<ApprovalEndClass, string>> = {
  get expired() {
    return withNeutral(t("approvalsCards.permFailures.expired"));
  },
  get cancelled_by_caller() {
    return withNeutral(t("approvalsCards.permFailures.cancelledByCaller"));
  },
  get send_failed() {
    return withNeutral(t("approvalsCards.permFailures.sendFailed"));
  },
  get daemon_restarted() {
    return withNeutral(t("approvalsCards.permFailures.daemonRestarted"));
  },
  get run_ended() {
    return withNeutral(t("approvalsCards.permFailures.runEnded"));
  },
  get cancelled() {
    return withNeutral(t("approvalsCards.permFailures.cancelled"));
  },
};
