/** Namespace `approvalsCards`. Keys are camelCase paths; values are the exact English texts. */
export default {
  noticeTexts: {
    elapsed: {
      justNow: "just now",
      aboutMinutesAgo: "about {minutes} minutes ago",
      almostAnHourAgo: "almost an hour ago",
      aboutHoursAgo: "about {hours} hours ago",
      yesterday: "yesterday",
      aboutDaysAgo: "about {days} days ago",
    },
    lateYes:
      "It has been a while ({ago}) since I asked you about this: {action}. Since the deadline has passed, I did nothing. If you still want it, ask me again.",
    lateYesNoSummary:
      "It has been a while ({ago}) since I asked you about that. Since the deadline has passed, I did nothing. If you still want it, ask me again.",
    lateNo: "Alright, I dropped it.",
    restart:
      "I restarted while {count} thing(s) were waiting for your answer, so I did none of them. If you still want them, ask me again.",
  },
  permFailures: {
    daemonUnreachable:
      "The permission step could not reach the assistant daemon, so this tool call got no permission decision.",
    tokenRevoked:
      "The permission step was refused because the credentials of this run are no longer valid, so this tool call got no permission decision.",
    payloadInvalid:
      "The permission step could not read the request because its format was invalid, so this tool call got no permission decision.",
    hookFailed:
      "The permission step failed inside the daemon before the owner could be asked, so this tool call got no permission decision.",
    waitTimeout:
      "The permission step stopped waiting for an answer before one arrived, so this tool call got no permission decision.",
    unexpected:
      "The permission step failed for an unexpected reason, so this tool call got no permission decision.",
    expired:
      "The owner did not answer before the permission request timed out, so this tool call got no permission decision.",
    cancelledByCaller:
      "The permission request was withdrawn because the permission step closed its connection, so this tool call got no permission decision.",
    sendFailed:
      "The owner could not be reached to answer the permission request, so this tool call got no permission decision.",
    daemonRestarted:
      "The assistant daemon restarted while the permission request was waiting, so this tool call got no permission decision.",
    runEnded:
      "The run ended while the permission request was waiting, so this tool call got no permission decision.",
    cancelled:
      "The permission request was cancelled before the owner answered, so this tool call got no permission decision.",
    neutral:
      "Nothing here tells you whether the underlying action happened, so say nothing either way about its outcome. Report only what happened to the permission step and ask the owner what to do next.",
  },
} as const;
