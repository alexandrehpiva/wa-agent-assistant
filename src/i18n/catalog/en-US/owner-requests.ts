/** Namespace `ownerRequests`. One line each: what the daemon asked the owner, shown in the panel while the request waits. */
export default {
  approvalFallback: "An action waits for your yes or no",
  revival: "Confirm again an action whose request had expired",
  code: {
    restart: "Type the authenticator code to restart the daemon",
    settings: "Type the authenticator code to confirm a change to the settings",
    unlock: "Type the authenticator code to release a bypass",
    channel: "Type the authenticator code asked by {label}",
    vault: "The password vault asks you to approve the use of credentials",
    siteCode: "The password vault asks for the code of a site",
  },
  sessionQuestion: "The session {session} asked you a question",
  watchCreate: "Confirm a new watch",
  watchEdit: "Confirm a change to a watch",
  teamsReply: "Confirm a reply that will be sent in Teams",
  unlockConfirm: "Say whether the daemon should ask the code for a wide unlock",
  resend: "Choose which rejected note to send again",
  lateMessages: "Decide what to do with the messages that arrived late",
  scheduleUndo: "Undo a schedule change the group assistant made, or keep it",
  openAdd: "Confirm adding a note to the box of the session {session}",
} as const;
