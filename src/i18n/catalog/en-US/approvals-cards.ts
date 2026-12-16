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
  summary: {
    unresolvedRecipient: "UNRESOLVED recipient {label}",
    truncatedNote: "[truncated: {limit} of {total} characters shown]",
    unserializableInput: "[unserializable input]",
    mentionsOne: "mentions {count}: {shown}",
    mentionsMore: "mentions {count}: {shown} +{more}",
    mediaFallback: "media",
    tainted: "[this run read content from other people]",
    delegatedSession: "[delegated session {session}]",
    replyTo: "in reply to {message}",
    sendText: "send the text to {chat}: {text}",
    sendFile: "send the file ({kind}) {path} to {chat}",
    sendFileWithCaption: "send the file ({kind}) {path} to {chat} with the caption {caption}",
    sendLocation: "send the location ({latitude}, {longitude}) to {chat}",
    sendLocationNamed: "send the location ({latitude}, {longitude}) {name} to {chat}",
    sendContacts: "send {count} contact card(s) to {chat}: {contacts}",
    sendPoll: "send the poll {question} with the options {options} to {chat}",
    forwardMessage: "forward the message {messageId} from {chat} to {toChat}",
    editMessage: "edit the message {messageId} in {chat} to {text}",
    createDraft: "create a draft ({type}) for {chat}: {input}",
    react: "react with {emoji} to the message {messageId} in {chat}",
    markRead: "mark the messages as read in {chat} (the sender sees it)",
    setTyping: 'show "{state}" in {chat} (the other person sees it)',
    starMessage: "star the message in {chat}: {input}",
    pinChat: "pin the chat in {chat}: {input}",
    muteChat: "mute the chat in {chat}: {input}",
    archiveChat: "archive the chat in {chat}: {input}",
    sendSessionMessage: "send a message to the Claude session {sessionId} ({mode}): {text}",
    sendSessionMessageWithContext:
      "send a message to the Claude session {sessionId} ({mode}): {text}, with the assistant's context {context}",
    openSessionInFolder: "open a new Claude session in {projectDir} ({mode}) with the request {prompt}",
    openSessionInWorkingFolder:
      "open a new Claude session in the sessions working folder ({mode}) with the request {prompt}",
    removeSession:
      "remove the Claude session {session} from the list, {activity} (the history stays on disk)",
    deleteOwnMessage:
      "delete a message you sent yourself in your own chat: {kind} from {at}{file} (only on your side; nothing is sent to anyone)",
    deleteOwnMessageFile: ", file {name}",
    deleteOwnMessageUnknown:
      "delete the message {id} from your own chat (it is not in the daemon's records, so nothing will be done)",
    activityKnown: "last activity {when}",
    activityUnknown: "last activity unknown",
    busyEndsWork: "[WARNING: work is in progress in it; that work will be ended]",
    busyNoConfirm: "[WARNING: work is in progress in it; without confirmation, nothing will be done]",
    originWarning: "[WARNING: not created by the assistant; it will be refused]",
    createRoutine:
      "create the scheduled routine {name} {where}: {what}, on the cron schedule {cron} (time zone America/Sao_Paulo)",
    createRoutineInFolder:
      "create the scheduled routine {name} {where}: {what} in the folder {folder}, on the cron schedule {cron} (time zone America/Sao_Paulo)",
    routineRunCommand: "run the command {command}",
    routineAskAgent: "ask a Claude agent {prompt}",
    routineExistingRunCommand: "runs the command {command}",
    routineExistingAskAgent: "asks a Claude agent {prompt}",
    machineNamed: "on the machine {node}",
    machineHere: "on this machine",
    routineFrequencyWarning: "[WARNING: runs {frequency}]",
    routineDetails: ", which {what}, cron {cron} (time zone America/Sao_Paulo, {state})",
    routineDetailsInFolder:
      ", which {what} in the folder {folder}, cron {cron} (time zone America/Sao_Paulo, {state})",
    routineEnabled: "enabled",
    routinePaused: "paused",
    routineDelete: "delete",
    routineResume: "resume",
    routinePause: "pause",
    routineHead: "{action} the scheduled routine {ref} {where}",
    routineHistoryKept: "(the run history is kept)",
    routinePauseNote: "(agent-mesh cannot pause a routine: it is recreated with the same content)",
    routineNotByAssistant: "[this routine was not created by the assistant]",
    waitForMessages: "wait for new WhatsApp messages (blocks the run)",
    runShellCommand: "run the shell command {command}",
    writeFile: "write the file {path}: {input}",
    editFile: "edit the file {path}: {input}",
    editNotebookFile: "edit the notebook the file {path}: {input}",
    fetchUrl: "fetch the URL {url}",
    webSearch: "search the web for {query}",
    callTool: "call {tool} with {input}",
    promptPreviewNote:
      '(the request has {total} characters; I showed the start and the end, the middle is the "...")',
    delegated: {
      bypassOn: "with bypass on",
      readOnly: "read-only",
      approveEach: "asking for your approval on each action",
      automatic: "automatic",
    },
    frequency: {
      everyMinutePerHour: "every minute, {perHour} times per hour",
      everyMinutePerDay: "every minute, ~{perDay} times per day",
      everyMinutesPerHour: "every {every} minutes, {perHour} times per hour",
      everyMinutesPerDay: "every {every} minutes, ~{perDay} times per day",
    },
  },
  prompts: {
    elapsed: {
      justNow: "just now",
      aboutAMinuteAgo: "about a minute ago",
      aboutMinutesAgo: "about {minutes} minutes ago",
      almostAnHourAgo: "almost an hour ago",
      anHourAgo: "about an hour ago",
      yesterday: "yesterday",
      dayBeforeYesterday: "the day before yesterday",
      aboutDaysAgo: "about {days} days ago",
      aboutHoursAgo: "about {hours} hours ago",
    },
    approvalRequest: {
      variant1: "Can I {action}? You can answer right here.",
      variant2: "Do you want me to do this: {action}? Let me know.",
      variant3: "Quick one: can I {action}?",
      variant4: "I'm about to {action}. Should I go ahead?",
      variant5: "Before I go on: can I {action}? Just reply.",
      variant6: "Can I really {action}? Reply here and I'll do it.",
    },
    sessionQuestionRelay: {
      variant1: "Session {session} is asking: {question} Answer by quoting this message.",
      variant2: "Heads up, session {session} wants to know: {question} Quote this message to answer.",
      variant3: "Question from session {session}: {question} Answer me by quoting this one.",
      variant4: "{session} needs an answer: {question} Answer by quoting this message.",
      variant5: "A question came in from session {session}: {question} Quote this message and tell me.",
    },
    revivalAsk: {
      variant1:
        "Wow, it has been a while since you asked me to {action} ({elapsed}). Are you sure you still want that?",
      variant2:
        "Hey, you asked me to {action} and it sat idle ({elapsed}). Do you still want me to do it now?",
      variant3:
        "Do you still want to {action}? You asked for this a while back ({elapsed}) and I want to be sure.",
      variant4:
        "Hmm, quite some time has passed since you asked me to {action} ({elapsed}). Are you sure you want that now?",
      variant5:
        "Hold on, this one is old: you asked me to {action} ({elapsed}). Do you really want me to do it now?",
      variant6:
        "Just confirming: it has been a while since you asked me to {action} ({elapsed}). Is that still what you want?",
    },
    revivalSensitive: {
      variant1:
        "That one is sensitive and too much time has passed, so I won't redo it on my own. If you still want it, ask me again.",
      variant2:
        "Since this is sensitive and sat idle for a long time, I'd rather not resume it on my own. Ask me again if you still want it.",
      variant3:
        "That one is delicate and has gone cold, so I won't redo it by myself. If you still want it, just ask me again.",
      variant4:
        "Because it is a sensitive and old matter, I won't resume it on my own. Ask me again if it still makes sense.",
      variant5:
        "This is sensitive and already left behind, so I won't do it unless you ask again. Go ahead and ask if you still want it.",
    },
    ackYes: {
      variant1: "Great, doing it now.",
      variant2: "Done deal, I'm on it.",
      variant3: "Agreed, going ahead.",
      variant4: "Okay, doing it now.",
      variant5: "Okay, leave it to me.",
    },
    ackNo: {
      variant1: "Alright, I dropped it.",
      variant2: "Okay, I won't do it then.",
      variant3: "Done, forget about it.",
      variant4: "Okay, I set it aside.",
      variant5: "No problem, I won't do it.",
    },
    sessionAnswerAck: {
      variant1: "Sent it to {session}.",
      variant2: "Done, I passed your answer on to {session}.",
      variant3: "I let {session} know.",
      variant4: "Answer delivered to {session}.",
      variant5: "Done, {session} has received it.",
    },
    ambiguousTargetQuestion: {
      variant1: "Is it {first} or {second}? Answer by quoting the right message.",
      variant2: "I have two waiting: {first} and {second}. Quote the message of the one you mean.",
      variant3: "I'm unsure here: is it {first} or {second}? Quote the message so I know.",
      variant4: "Which one? {first} or {second}. Answer by quoting the message.",
      variant5: "Help me out: do you mean {first} or {second}? Quote the right message.",
    },
    nothingToConfirm: {
      variant1: "Nothing is waiting for an answer right now.",
      variant2: "At the moment I'm not waiting on anything from you.",
      variant3: "Nothing pending here.",
      variant4: "I have nothing for you to confirm right now.",
      variant5: "Everything is up to date, nothing waiting for an answer.",
    },
    unreadReply: {
      variant1: "I did not understand that as a yes or a no, so I left things as they were.",
      variant2: "I could not tell whether that was a yes or a no, so I changed nothing.",
      variant3: "I'm not sure whether that was a yes or a no. I left everything as it was.",
      variant4: "That did not look like a yes or a no, so I did nothing.",
      variant5: "It wasn't clear, yes or no? For now I changed nothing.",
    },
    codeBelongsElsewhere: {
      variant1: "That code is for something else, not for the message you quoted.",
      variant2: "That code does not match the quoted message, it belongs to another matter.",
      variant3: "The code you sent is for something else. I did nothing.",
      variant4: "That code belongs to another matter, so I left things as they were.",
      variant5: "Hey, that code is not for this message. I changed nothing.",
    },
    needsQuote: {
      variant1: "For this one I need you to answer by quoting my message, a loose yes is not enough.",
      variant2: "This one is more delicate: answer by quoting its message, then I'll go ahead.",
      variant3: "This time quote my message when you answer, so I'm sure which one it is.",
      variant4: "A loose yes does not count for this one. Answer by quoting the message I sent you.",
      variant5: "I want to be sure which one it is: answer me by quoting the message of this request.",
    },
    tooLateToAnswer: {
      variant1: "That one is past its deadline, so I did nothing. Ask me again if you still want it.",
      variant2:
        "It arrived too late for that one, I did not run anything. If you still want it, ask me again.",
      variant3: "That one is already past its deadline and I did nothing. Just ask me again.",
      variant4: "It was already too late for that one, so it stayed on hold. Ask me again if you want.",
      variant5: "That one is past its time, I ran nothing. You can ask me again.",
    },
    codeAsk: {
      variant1:
        "To unlock {unlocks} I need the confirmation code from your authenticator app, the 6-digit one. Can you tell me?",
      variant2:
        "For {unlocks}, can you send me the confirmation code from your authenticator app, the 6-digit one?",
      variant3:
        "I need the confirmation code from your authenticator app, the 6-digit one, to unlock {unlocks}. Can you send it here?",
      variant4:
        "For me to unlock {unlocks}, what is the confirmation code from your authenticator app? The 6-digit one.",
      variant5:
        "Tell me the confirmation code from the authenticator app, the 6-digit one, and I'll unlock {unlocks}.",
    },
    codeAccepted: {
      variant1: "Thanks, I deleted your message. {unlocks} is unlocked.",
      variant2: "Nice, I deleted the code from the chat and unlocked {unlocks}.",
      variant3: "Done, I deleted your message and unlocked {unlocks}.",
      variant4: "Thank you! I deleted the code and {unlocks} is already unlocked.",
      variant5: "All good: I deleted your message and unlocked {unlocks}.",
    },
    codeAcceptedDeleteFailed: {
      variant1:
        "Thanks, I unlocked {unlocks}, but I could not delete your message, so the digits are still in the chat. They only work once, though.",
      variant2:
        "I unlocked {unlocks}. I just could not delete your message: the digits are still there, but they are valid only once.",
      variant3:
        "Done, {unlocks} is unlocked. I could not delete the code from the chat, delete it yourself if you can; either way it won't work again.",
      variant4:
        "{unlocks} is unlocked, but the message with the code stayed in the chat because I could not delete it. It only works once.",
      variant5:
        "I unlocked {unlocks}. Heads up: I could not delete your message, the digits are still there, but they are no longer valid.",
    },
    codeWrong: {
      variant1: "That code did not match. Check the app and send it again.",
      variant2: "Hmm, that code did not work. Look at the app again and send it to me.",
      variant3: "It was not that one, the code did not match. Check the app and try again.",
      variant4: "That code did not go through. Take a look at the app and send it again.",
      variant5: "It did not match here. Check the code in the app and send it again.",
    },
    codeWindowPassed: {
      variant1:
        "That code is out of date, the app changes it from time to time. Send me the new one that shows up there.",
      variant2: "That arrived late: the code already changed in the app. Send me the one showing now.",
      variant3: "The app already showed another code after that one. Send me the new one.",
      variant4: "That code got stale, the app already renewed it. Send the current one.",
      variant5: "That code ran out of time, the app changes it by itself. Send me the new one.",
    },
    codeLockedOut: {
      variant1: "That was a few wrong tries in a row, so I'll pause for a bit for safety. Try again shortly.",
      variant2: "There were several wrong codes, I'll take a pause for safety. Try later.",
      variant3:
        "To protect you, I stopped accepting codes for a while after so many mistakes. Try again shortly.",
      variant4: "Too many errors in a row, so I paused for safety. Try again in a little while.",
      variant5: "I'll hold off for a bit for safety, there were several wrong tries. Try again later.",
    },
    codeReplayed: {
      variant1: "I already used that code. Wait for the app to show a new one and send it to me.",
      variant2: "That one was already used. When the app changes it, send me the new one.",
      variant3: "I already used that code before, it only works once. Send me the next one from the app.",
      variant4: "That code was already spent. Wait for the app to change and send me another.",
      variant5: "I already received that one. Get the next code from the app and send it to me.",
    },
    codeSuffix: {
      variant1: " (if you need it, the code is {code})",
      variant2: " (code {code})",
      variant3: " (this one's code is {code})",
      variant4: " (to type: {code})",
      variant5: " (code: {code})",
      variant6: " (this is {code})",
    },
    revivalLaunchFailed: {
      variant1: "I could not resume that right now. If you still want it, ask me again.",
      variant2: "I tried, but I could not start it right now. Ask me again if you still want it.",
      variant3: "I could not go through with it this time, so I did nothing. Just ask me again.",
      variant4: "Something went wrong resuming it, and I did nothing. Ask me again when you can.",
      variant5: "It did not move on my side, nothing was done. Ask me again if it still makes sense.",
    },
  },
} as const;
