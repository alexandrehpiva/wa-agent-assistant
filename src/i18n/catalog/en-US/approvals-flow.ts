/**
 * Namespace `approvalsFlow`: approval requests (agent/approvals), the human gate (agent/human-gate: Mac dialog,
 * authenticator code, what an action does) and the permission tool. Keys follow the source file; values are the
 * exact English texts.
 */
export default {
  approvalService: {
    runInactive: "This run is no longer active.",
    fabricatedRequest: "This permission request does not match a tool call of this run.",
    alreadyDecided: "This tool call already has a decision.",
    hardDenied: "Denied by the safety policy: {reason}.",
    tierDenied: "This action is not available to the assistant. The owner can do it from a terminal.",
    locked: "Approvals are paused after repeated wrong codes.",
    pendingPerRun: "Too many approvals are waiting for the owner in this run.",
    perHour: "Too many approval requests in the last hour.",
    summaryWarning:
      "{summary} [WARNING: {redactions} secret-like value(s) are hidden in this summary but will be sent exactly as written]",
    fallbackCard:
      'Approval {code}: {summary}\nReply "yes {code}" to allow or "no {code}" to deny. Expires in {ttlMin} min.',
    delegatedNote: " This request comes from a Claude session that I am running for you.",
    taintedNote: " This request came from other people's content, not from you, so take a careful look.",
    strictRouteNote:
      " To release it, reply to THIS message (swipe to reply) with yes; a bare yes or a thumbs up does not count in this case.",
    redactionsNote:
      " Warning: {redactions} secret-like value(s) are hidden in this summary, but will be sent exactly as written.",
    cancelledForAdjust:
      "The owner is adjusting this request with the assistant, so it was cancelled. Do not repeat the original, do not act on your own and do not look for another way to do it. Wait for a new request.",
    ownerDenied: "The owner denied this action.",
    requestLabel: "the request",
  },
  permissionTool: {
    unsupportedInput: "The approved input has an unsupported shape.",
    notAvailable: "The assistant approvals are not available.",
  },
  revival: {
    revivalPrompt:
      "Perform exactly this one action and then stop: call {toolName} with this input: {inputJson}. Do nothing else.",
  },
  dialogText: {
    title: "wa-agent-assistant: approve this action?",
    action: "Action: {action}",
    claimedActor: "Claimed actor: {actor} (unverified)",
    time: "Time: {time}",
    details: "Details:",
    moreDetails: "(+{count} more)",
    pressDeny: "If you did not just run a wa command, press Deny.",
  },
  osascriptPresence: {
    approveButton: "Approve",
    denyButton: "Deny",
  },
  terminalCode: {
    openCardRequester: "you, by answering 1 on my card that offers adding a closed session to the list",
  },
  humanGate: {
    browserSessionRequester:
      "a group assistant, which wants to open a browser with a copy of your cookies to serve a request from the group",
    noTerminalRequester:
      "a command without a terminal, coming from an agent session or another program on your Mac, and not from you here in the chat",
    tooManyConfirmations:
      "Too many confirmation requests arrived within 10 minutes. I will deny the next ones for 10 minutes, for safety.",
    requestExpired:
      "The request to {counted} expired without the code, so nothing changed. If you still want it, just ask again.",
    moreChanges: "more changes",
    denyError: 'Human gate denied "{action}": {reason}',
    assistantCannotSatisfy: "the assistant cannot satisfy the human gate",
    tooManyDialogs: "too many dialogs in 10 minutes",
    tooManyRequests: "too many requests in 10 minutes",
    dialogResult: "dialog result: {outcome}",
    codeResult: "code result: {outcome}",
    noTerminalUnavailable:
      "I need the authenticator app code to {words}, and without the assistant running I cannot ask through WhatsApp. Run it in a terminal to type the code.",
    noTerminalBusy:
      "Another code request is already waiting for the owner on WhatsApp. Nothing changed. Try again after they answer or the request expires (10 minutes).",
    noTerminalRateLimited:
      "Too many code requests through WhatsApp in a short time, so this one was not made. Nothing changed. Try again later or run it in a terminal.",
    noTerminalRecentlyDenied:
      "The owner denied or let this same request expire in the last 24 hours, so I will not ask again. Nothing changed.",
    noTerminalTooBroad:
      "This change is too large to describe in full in a message to the owner, so I did not ask through WhatsApp. Nothing changed. Make it in smaller parts or run it in a terminal.",
    noTerminalDenied: "The owner did not confirm with the code on WhatsApp. Nothing changed.",
    noTerminalSuperseded:
      "The code request was replaced by another before the owner answered. Nothing changed. If you still want it, just ask again.",
    noTerminalLocked:
      "The code gate locked for a while after wrong codes on WhatsApp. Nothing changed. Try again later or run it in a terminal.",
    noTerminalTimeout:
      "The code request on WhatsApp expired without an answer (10 minutes). Nothing changed.",
    noChannel:
      "This action needs the authenticator app code, which is not configured (wa totp setup) or not available right now. The action was denied.",
    codeRequired: "I need the authenticator app code to {words}. Run it in a terminal to type the code.",
    lockedWrongCodes: "Too many wrong codes in a row: the gate is locked for a while. The action was denied.",
    notEnrolled:
      "The authenticator app is not enrolled or the Keychain did not respond. The action was denied.",
    codeReplayed: "That code was already used. Wait for the app to show the next one and try again.",
    codeMismatch: "The code did not match. Check the app and try again.",
  },
  gateWords: {
    actions: {
      shutDownDaemon: "shut down the wa daemon",
      turnOnAssistant: "turn on the assistant",
      loosenAssistantConfig: "loosen the assistant configuration",
      changeAssistantLimits: "change the assistant limits",
      applyLooserConfig: "apply a looser configuration than the approved one",
      changeWaPolicy: "change the wa policy",
      saveContactAlias: "save a contact alias",
      deleteContactAlias: "delete a contact alias",
      sendMessageDraft: "send a message draft",
      disconnectWhatsapp: "disconnect WhatsApp",
      rollBackMemory: "roll back a memory version",
      changeInstallation: "change the wa installation",
      grantSessionBypass: "grant a session bypass",
      resendRefusedNote: "resend to a session a note of yours that was refused",
      changeOpenSessionsList: "change the list of sessions I may open in VSCode to read a note of yours",
      changeDoctorDecided: "change which wa doctor warnings are already decided",
      changeWebChannel: "turn the panel chat (web channel) of the assistant on or off",
      changeGroupsReplied: "change which WhatsApp groups the assistant replies in",
      openBrowserWithCookies: "open a browser with a copy of your cookies for a group assistant",
      quitVsCode: "quit Visual Studio Code on this Mac",
      enrollAuthenticator: "enroll the authenticator app",
      deleteAuthenticatorEnrollment: "delete the authenticator app enrollment",
    },
    modes: {
      readOnly: "read-only",
      approveEach: "ask for approval on every action",
      automatic: "automatic",
      on: "on",
      off: "off",
      always: "always",
      draftOnly: "draft only",
      send: "send",
    },
    paths: {
      sessionsMode: "the sessions mode",
      assistant: "the assistant",
      webChannel: "the panel chat (web channel) of the assistant",
      restartViaWhatsapp: "restart via WhatsApp",
      sessionsInbox: "the sessions inbox",
      groups: "the groups the assistant replies in",
      openSessionsList: "the list of closed sessions I may open in VSCode to read a note of yours",
      openFallbackResume:
        "run headless a listed session that fails to open in VSCode (nobody sees or approves anything in that run)",
      cursorControl: "Cursor session control",
      cursorDefaultForce: "letting a Cursor launch run commands and edit files without asking again",
      cursorMaxConcurrent: "how many Cursor sessions may run at the same time",
      cursorProjectsRoots: "the folders where I look for Cursor chats",
      sessionsBrowser: "the sessions browser",
      sessionsBrowserExecutable: "the sessions browser executable",
      teamsCommand: "the program that reads Teams for the watches",
      ttsEnabled: "audio replies",
      piperPython: "the Python used for the Piper voice",
      piperModelDir: "the Piper voices folder",
      mlxAudioPython: "the Python used for audio replies",
      mlxAudioHfHome: "the voice models folder",
      mlxAudioRefAudio: "the voice reference audio",
      policyMode: "the wa send mode",
      policyAllowGroups: "sending to groups",
      policyGroupSendConfirmation: "your confirmation of every group send",
      policyGroupsWithoutConfirmation: "the groups without your confirmation on every send",
      policyAgentMayConfirmDrafts: "draft confirmation by agents",
      policyHumanGate: "the confirmation gate",
      policyHumanGateMacDialog: "the macOS popup on the gate",
      policyDryRun: "the dry-run mode with no sending",
    },
    nullValues: {
      executablePathDefault: "automatic (the system default)",
      teamsCommandDefault: "automatic (I look in PATH and the usual folders)",
    },
    changeLabeled: "change {label} from {before} to {after}",
    changeSetting: "change the {path} setting from {before} to {after}",
    securityChange: "make a security change in wa",
    recipients: {
      groupWithId: "the group with id {id}",
      anonymousContact: "the contact with anonymous id {id}",
      number: "the number {number}",
      entry: "the entry {entry}",
      address: "the address {entry}",
      namedGroup: "the group {name} (id {id}, the group's current name)",
      withContactName: "{thing} ({name}, name saved in your contacts)",
      withoutContactName: "{thing} (no name saved in your contacts)",
    },
    lists: {
      joinAnd: "and",
      recipientList: "to the list of who may receive messages sent by the agent",
      noCardList:
        "to the list of groups that receive agent messages without waiting for your yes on every send",
      addRecipients: "add {items}{tail} {list}",
      moreEntries: {
        one: ", plus {count} more entry",
        other: ", plus {count} more entries",
      },
      allSessions: "all sessions",
      session: "session {id}",
      addOpenSessions:
        "add {items}{tail} to the list of closed sessions I may open in VSCode to read a note of yours",
      moreSessions: {
        one: ", plus {count} more session",
        other: ", plus {count} more sessions",
      },
    },
    backends: {
      loopback: "the local 9router backend (loopback LLM)",
      nineRouterModel: "9router at {server} with model {model}, with the assistant tools",
      claudeFolder: "the Claude Code account in folder {account}",
      newClaudeAccounts: {
        one: "one new Claude Code account",
        other: "{count} new Claude Code accounts",
      },
      localBackendLlm: {
        one: "the local 9router backend (LLM)",
        other: "{count} local 9router backends",
      },
      nineRouterModels: {
        one: "one 9router model with the assistant tools",
        other: "{count} 9router models with the assistant tools",
      },
      addToQueue: "add {items}{tail} to the queue of accounts that answer for me",
      moreAccounts: {
        one: ", plus {count} more account",
        other: ", plus {count} more accounts",
      },
    },
    groups: {
      fallback: "change the groups the assistant replies in",
      contact: "the contact {contact}",
      letReplyIn: "let the assistant reply in the group {name} (id {id})",
      changeWhatMayDo: "change what the assistant may do in the group {name}",
      onRequestOf: "on request of {senders} (besides you)",
      readingContext: "reading as context {files}",
      changeRoutines: "able to change the schedule of the routines {schedules}",
      repliesPerHour: "with up to {count} replies per hour",
      headlessBrowser: "able to use an isolated headless browser, without login, to open pages",
      loadingSkills: "loading the skills {skills}",
      shoppingList: "keeping a group shopping list (the assistant writes, checks off and deletes its items)",
      photosPerHour: "able to send up to {count} photos per hour",
      moreGroups: {
        one: " and {count} more group",
        other: " and {count} more groups",
      },
    },
    browserSession: {
      session:
        "copy only the cookies of {domains} from your {browser} browser into a temporary browser for the assistant of the group {group}, for {minutes} minutes; it will only be able to look, and not to buy, pay or change account data; reason the assistant gave (its own text, unverified): {reason}",
      fallback: "open a browser with cookies for a group assistant",
    },
    moreChanges: {
      one: "{joined}, and {count} more change",
      other: "{joined}, and {count} more changes",
    },
  },
} as const;
