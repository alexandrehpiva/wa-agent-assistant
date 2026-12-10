/** Namespace `groupAssistant`. Keys are camelCase paths; values are the exact English texts. */
export default {
  text: {
    denial: {
      routineNotAllowed: "that routine is not allowed for me to change",
      invalidTime: "the time is not valid (use HH:MM, from 00:00 to 23:59)",
      noTimes: "no time was given",
      tooManyPerDay: "it would exceed the daily limit of runs",
      cronNotSimple:
        "that routine does not run at a simple daily time, so only whoever created it can change it",
      templateMissing: "I could not find the routine",
      nothingToChange: "it was already that way",
      usedWeb:
        "I searched the web in this answer, and for safety I do not touch a schedule in the same request: ask again with only the schedule change",
      ameshFailed: "the scheduler refused or did not answer, nothing was changed",
      partial:
        "the scheduler failed halfway through the change and I could not undo everything, so the schedule may be half applied; I already told the owner",
    },
    scheduleUpdated: "Schedule of {routine} updated: before {before}, now {after}.",
    scheduleNotChanged: "I did not change the schedule of {routine}: {reason}.",
    ownerScheduleChanged:
      "The assistant of the group {groupName} changed the schedule {routine} at the group's request.",
    ownerBeforeNow: "Before: {before}. Now: {after}. Times are in your Mac's local time.",
    ownerWhoAsked: "Who asked in the group: {who}.",
    unidentifiedRequester: "could not be identified",
    ownerUnallowedRead:
      "The assistant also read recent messages from people you did not allow ({names}): check that the request really came from someone you allowed.",
    ownerUndoOffer: `To go back to the previous time ({before}), reply to this notice with "undo" or just 1.`,
    undone: "Undone: {routine} went back to {after} (it was {before}).",
    undoneAlready: "{routine} was already at the previous time, so I did not need to change it.",
    undonePartial:
      "I could not undo everything: the scheduler failed halfway and {routine} may be half applied. Check with the scheduler.",
    undoDenied:
      "I could not undo the change to {routine}: {reason}. The card stays open so you can try again.",
    ownerPartial:
      "A schedule change requested in the group {groupName} failed halfway and I could not undo everything: {routine} may be half applied. State now: {state}. Check with the scheduler.",
    stateUnreadable: "I could not read the state right now",
    ownerLimit:
      "The assistant of the group {groupName} reached the limit of {maxPerHour} replies per hour. The next messages go unanswered until the hour turns.",
    ownerSuspended:
      "The assistant of the group {groupName} failed {failures} times in a row and stopped for {minutes} minutes. After that it resumes on its own.",
    voiceFailure: "I could not listen to that audio right now. Can you send it as text?",
    voiceTooLong: "That audio is too long for me to listen to. Can you send it as a short text?",
    failure: "I could not answer right now. Can you try again in a moment?",
    sessionDenial: {
      browserOff: "the browser is not turned on for this group",
      usedWeb:
        "I browsed the web in this answer, and for safety I only open a logged-in session when the request comes directly from you: ask again",
      rateLimited: "I already asked for too many authorizations in the last hour",
      invalidRequest: "the session request was invalid",
      denied: "the owner did not authorize it",
      timeout: "the owner did not answer in time",
      unavailable: "I could not ask the owner for the code right now",
      busy: "another code request is already waiting for the owner",
      noDefaultBrowser: "I could not find the owner's browser to copy the session from",
      noCookies: "the owner's browser has no saved session on those sites",
      error: "something went wrong while preparing the session",
    },
    sessionDenied: "I did not open the logged-in session: {reason}. I continue without a login.",
    sessionOpened:
      "The owner authorized a logged-in session on {domains} for {minutes} minutes, only to look (no buying and no changing account data).",
  },
  engine: {
    photoDefaultCaption: "Listing photo",
    cardNoLongerOpen: "That card is no longer open.",
    groupNotConfigured: "That group is no longer configured, so I did not touch the schedule.",
  },
  replyCheck: {
    ungrounded:
      "I could not confirm these details with confidence, so I prefer not to pass on amounts or contacts without a source. Could you ask me in another way or ask me to search again?",
    confirmMarker: "[confirm]",
    removedMarker: "[removed]",
  },
  context: {
    unnamedMember: "unnamed member",
  },
  schedule: {
    noSchedule: "no schedule",
    slotOff: "{time} (off)",
    slotsPaused: "{list} (paused)",
    viewNotFound: "{routine}: not found",
    viewLine: "{routine}: {slots}",
    viewLineReadOnly: "{routine}: {slots} (not a simple daily time: read only)",
  },
  // @@END@@
} as const;
