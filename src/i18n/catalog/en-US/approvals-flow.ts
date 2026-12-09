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
  },
  gateWords: {
    actions: {
      shutDownDaemon: "shut down the wa daemon",
      turnOnAssistant: "turn on the assistant",
      loosenAssistantConfig: "loosen the assistant configuration",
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
