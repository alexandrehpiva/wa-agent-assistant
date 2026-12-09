/**
 * Failure classes of the permission step and the text the MODEL reads for each one.
 *
 * Rules for the texts: (1) each class has its own text, so the owner and the log can tell what happened;
 * (2) no text claims the action was or was not performed (the permission step does not know), they only say
 * what happened to the permission step and tell the model to report that to the owner; (3) no content: no
 * tool input, no summary, no code, no token.
 */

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

const NEUTRAL =
  "Nothing here tells you whether the underlying action happened, so say nothing either way about its outcome. Report only what happened to the permission step and ask the owner what to do next.";

export const PERM_FAILURE_TEXT: Readonly<Record<PermFailureClass, string>> = {
  daemon_unreachable: `The permission step could not reach the assistant daemon, so this tool call got no permission decision. ${NEUTRAL}`,
  token_revoked: `The permission step was refused because the credentials of this run are no longer valid, so this tool call got no permission decision. ${NEUTRAL}`,
  payload_invalid: `The permission step could not read the request because its format was invalid, so this tool call got no permission decision. ${NEUTRAL}`,
  hook_failed: `The permission step failed inside the daemon before the owner could be asked, so this tool call got no permission decision. ${NEUTRAL}`,
  wait_timeout: `The permission step stopped waiting for an answer before one arrived, so this tool call got no permission decision. ${NEUTRAL}`,
  other: `The permission step failed for an unexpected reason, so this tool call got no permission decision. ${NEUTRAL}`,
};

export const APPROVAL_END_TEXT: Readonly<Record<ApprovalEndClass, string>> = {
  expired: `The owner did not answer before the permission request timed out, so this tool call got no permission decision. ${NEUTRAL}`,
  cancelled_by_caller: `The permission request was withdrawn because the permission step closed its connection, so this tool call got no permission decision. ${NEUTRAL}`,
  send_failed: `The owner could not be reached to answer the permission request, so this tool call got no permission decision. ${NEUTRAL}`,
  daemon_restarted: `The assistant daemon restarted while the permission request was waiting, so this tool call got no permission decision. ${NEUTRAL}`,
  run_ended: `The run ended while the permission request was waiting, so this tool call got no permission decision. ${NEUTRAL}`,
  cancelled: `The permission request was cancelled before the owner answered, so this tool call got no permission decision. ${NEUTRAL}`,
};
