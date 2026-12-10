/** Owner chat commands and approval replies (agent/commands.ts) and the watch commands (watch/chat.ts, watch/window.ts). */
export default {
  commands: {
    help: `Commands (handled without running the assistant):
/status - state, today's spend and the queue
/cancel - stops the request in progress and drops the queued ones
/pause [reason] - stops replying until resumed on the Mac
/resume - asks the Mac to confirm and resume
/retry - runs the last interrupted or failed request again, once
/new - starts a new conversation (saved notes are kept)
/usage - per-backend usage of the queue (Claude accounts via claude -p /usage; the others: login and block state)
/lang [en-US|pt-BR] - shows or changes the language of my replies
/yes CODE or /no CODE (or /deny CODE) - answers an approval request`,
    approved: "Okay, doing it now.",
    denied: "Alright, I dropped it.",
    unknownCode: "I have no request waiting with that code.",
    alreadyUsed: "That code was already used.",
    wrongRun: "That request belongs to another request.",
    unexpectedError: "unexpected error",
    pauseReasonDefault: "paused from the self chat",
    paused: "Paused. I will not reply until you resume on the Mac (/resume or `wa agent resume`).",
    resumed: "Resumed.",
    resumeFailed: "I did not resume: {reason}",
    cancelRunning: "Cancelled the request in progress.",
    cancelIdle: "Nothing was running.",
    cancelDropped: "Dropped {count} message(s) from the queue.",
    retryQueued: "Running it again.",
    retryNothing: "There is nothing to run again.",
    retryUnavailable: "I can no longer read that request.",
    retryBusy: "I am busy and the queue is full. I will run it shortly.",
    newSession: "I will start a new conversation on the next request. Saved notes are kept.",
    usageUnavailable: "/usage is not available in this daemon.",
    langUnavailable: "/lang is not available in this daemon.",
  },
  watch: {
    paused: 'Paused the watch "{name}".',
    resumed: 'Resumed the watch "{name}".',
    deleted: 'Deleted the watch "{name}".',
    notFound: 'No watch named "{name}". See the names with /watches.',
  },
  window: {
    anyTime: "any time",
    everyDay: "every day",
    range: "{from} to {to}",
    daysRange: "{first} to {last}",
    dayNames: {
      sun: "Sun",
      mon: "Mon",
      tue: "Tue",
      wed: "Wed",
      thu: "Thu",
      fri: "Fri",
      sat: "Sat",
    },
  },
} as const;
