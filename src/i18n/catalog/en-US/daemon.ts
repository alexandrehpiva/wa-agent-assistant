/** Namespace `daemon`. Keys are camelCase paths; values are the exact English texts. */
export default {
  backendDoctor: {
    tableName: "Assistant backends",
    home: {
      name: "Assistant backends (Anthropic account)",
      detail:
        "the queue has no Claude account in ~/.claude: the assistant answers through the other providers, but dev sessions have no account to run on",
      fix: "Add a claude-cli entry with configDir null when you want dev sessions again.",
    },
    devSessions: "dev sessions",
    serves: "serves {classes}",
    servesNothing: "serves nothing",
    lastResort: {
      name: "Assistant last-resort fallback {id}",
      notArmed:
        "configured but not armed: no key in the Keychain, so it is skipped when every Claude account is out",
      fix: "Run `{command}`.",
      armed:
        "armed (model {model}); answers only when every other entry is out for {minutes} min or more; {out} of {total} other entries out, so it {state}; does not serve {lacks}",
      wouldAnswer: "would answer now",
      stayIdle: "stays idle now",
      lacksImages: "images",
      lacksGroups: "groups",
    },
    gateway: {
      list: "; {words}",
      model: "model {model}",
      nativePersona: "native persona",
      personaFolded: "persona folded into the text",
      parallelTools: "parallel tools",
      oneTool: "one tool at a time",
      seesImages: "sees images",
      noImages: "no images",
      servesGroups: "serves groups",
      noGroups: "no groups",
      noQuotaProbe: "no quota probe",
      quotaProbe: "quota probe",
    },
    running: {
      name: "Assistant backends (running)",
      notRunning: "the assistant is not running; the lines above are the approved queue it starts with",
      unknown:
        "the daemon did not say which queue the assistant runs; the lines above are the approved queue",
    },
    waitsRestart: {
      name: "Assistant backends (approved, waiting for restart)",
      detail: "an approved queue differs from the running one: it takes effect when the daemon restarts",
      fix: "Restart the daemon when it is convenient.",
    },
    proposed: {
      name: "Assistant backends (proposed)",
      needsCode:
        "config.json proposes a different queue: it adds an account or changes a folder, which needs the authenticator code; until then the approved queue stays",
      noCode:
        "config.json proposes a different queue that needs no code: the daemon approves it when it reloads config.json and runs it after a restart",
    },
    line: {
      name: "Assistant backend {id}",
      needsLogin: "needs login; skipped until it is logged in",
      loginFix: "Run `{command}`.",
      noOtherAccount: "no other account in the queue answers meanwhile",
      answersMeanwhileOne: "{accounts} answers meanwhile",
      answersMeanwhileMany: "{accounts} answer meanwhile",
      devWaitUntil: "; dev sessions wait until then",
      blockedUntil: "blocked until {at} (usage limit)",
      limitNoReset: "at the usage limit with no reset time given; tried again after {at}",
      loginNotChecked: "; login not checked",
      ok: "ok ({details})",
    },
    couldNotRead: "could not read the backend table: {reason}",
  },
  bootEscalation: {
    notConfirmed:
      "I could not get confirmation for the configuration change ({words}), so I am keeping the safer settings. If you still want to apply it, ask me again.",
    changedAgain:
      "The configuration file changed again while I was waiting for the code, so I applied nothing and am keeping the safer settings.",
  },
  connectionWatchdog: {
    noReason: "no reason given",
    why: {
      loggedOut: "The device was disconnected: scan the QR code again (wa login).",
      awaitingLogin: "Waiting for you to scan the QR code (wa login).",
      stopped: "The connection stopped ({reason}) and will not retry on its own: run wa doctor.",
      reconnecting:
        "Trying to reconnect ({reason}). If it does not come back, I will restart the daemon myself.",
    },
    duration: {
      minutes: "{count} min",
      hours: "{count} h",
      hoursMinutes: "{hours} h {minutes} min",
    },
    down: {
      title: "WhatsApp assistant offline",
      body: "No WhatsApp for {downFor}. {why}",
    },
    up: {
      title: "WhatsApp assistant back online",
      body: "The connection is back after {downFor} offline.",
    },
    restart: {
      title: "Restarting the WhatsApp assistant",
      body: "No WhatsApp for {downFor}; restarting the daemon to reconnect from scratch.",
    },
  },
  daemonStateSource: {
    allSessions: "all sessions",
    target: '{kind} "{name}"',
    routine: "routine",
    session: "session",
    openRequest: {
      releasingBypass: "releasing the bypass on {target}",
      restartingDaemon: "restarting the daemon",
      confirmingSettings: "confirming a change to the daemon settings",
      confirmation: "a confirmation",
    },
    action: {
      bypassGranted: "bypass granted to {target}",
      bypassRemoved: "bypass removed from {target}",
      codeRequestExpired: "code request for {target} expired without a valid code",
      codeRequestCancelled: "code request for {target} was cancelled",
    },
  },
  gateCode: {
    ask: {
      wantReally:
        "Do you really want to {words}? If so, send me the confirmation code from your authenticator app, the 6-digit one. It is valid for 10 minutes.",
      needConfirmation:
        "To {words} I need your confirmation: send me the 6-digit code from your authenticator app. It is valid for 10 minutes.",
      changeWaiting:
        "There is a change waiting for you: {words}. Send me the confirmation code from the authenticator app, the 6 digits, so I can go ahead. If it was not you, just ignore this.",
    },
    noTerminalAsk:
      "Unlock request made by {requester}.\n\nWhat changes: {words}.\n\nOnly send the 6-digit code from your authenticator app if you made this request and this is exactly it. It is valid for 10 minutes. If you do not recognize the request, do not reply: it expires on its own and nothing changes.",
    accepted: {
      thanksDeleted: "Thanks, I deleted your message. I will take care of this: {words}.",
      codeRightDoingNow: "Correct code, I deleted your message and will do this now: {words}.",
      done: "Done, I deleted your message. Confirmed: {words}.",
    },
    notEnrolled:
      "I do not have the authenticator app enrolled yet, so I could not check the code. Run wa totp setup in the Mac terminal and ask again.",
    unavailable:
      "I could not check the code right now, the Keychain did not answer. I left things as they were.",
  },
  main: {
    inboxListChangedWhileWaiting:
      "The configuration changed while I was waiting for the code, so I did not change the list of sessions I can open. If you still want to, ask again.",
    groupsChangedWhileWaiting:
      "The configuration changed while I was waiting for the code, so I did not change the assistant groups. If you still want to, ask again.",
    webChannelChangedWhileWaiting:
      "The configuration changed while I was waiting for the code, so I did not change the panel chat setting. If you still want to, ask again.",
    policyChangedWhileWaiting:
      "The configuration changed while I was waiting for the code, so I did not apply the change you confirmed. If you still want it, ask again.",
  },
  vaultBridge: {
    aSite: "a site",
    request: {
      howSeveral:
        "There are {count} open requests: reply with the request code in front. To approve: {code} and the 6 digits from the Vault. To deny: deny {code}.",
      howOne: "To approve, reply with just the 6-digit Vault code (your authenticator). To deny, reply deny.",
      header: "Vault: request {code}",
      item: "Item: {items}",
      noName: "(no name)",
      reason: "The agent said: '{reason}'",
      validWithRecipe:
        "Valid for {minutes} min once approved. The request expires in {left} min. Includes a login recipe proposed by the agent.",
      valid: "Valid for {minutes} min once approved. The request expires in {left} min.",
      ignoreIfNotYou: "If it was not you, ignore it: it expires on its own.",
    },
    accepted: "Vault: request {code} approved. The agent can log in now.",
    acceptedUntil: "Vault: request {code} approved until {time}. The agent can log in now.",
    grantedElsewhere: "Vault: request {code} approved from the terminal.",
    grantedElsewhereUntil: "Vault: request {code} approved from the terminal until {time}.",
    wrong:
      "Vault: the code did not match request {code}. Check that it is the Vault item in the authenticator (not the WhatsApp one) and send it again.",
    replayed: "Vault: that code was already used on request {code}. Wait for the next one and send it again.",
    locked: "Vault: locked after repeated wrong codes. Unlock it from the Mac terminal.",
    closed:
      "Vault: request {code} already expired or no longer exists (maybe you already approved it from the terminal). Nothing was approved just now.",
    siteAskApp:
      "Vault: the login at {label} asked for the code from the app. Reply with {code} and the digits (e.g. {code} 123456). Valid until {time}.",
    siteAskSms:
      "Vault: the login at {label} asked for the code sent by SMS or e-mail. Reply with {code} and the digits (e.g. {code} 123456). Valid until {time}.",
    siteHow: "To reply, send {code} and the digits of the code (e.g. {code} 123456).",
    siteAccepted: "Vault: I received the code for request {code} and already sent it to the site. Just wait.",
    siteNoRequest:
      "Vault: code request {code} had already expired or was answered. The code was not used; the agent must try the login again.",
    siteBadFormat:
      "Vault: that code does not have the right format (4 to 10 digits). Send it again, digits only.",
    siteUnreachable:
      "Vault: I could not deliver the code for request {code}. The agent must try the login again.",
    siteAmbiguous:
      "Vault: more than one request is waiting for a code ({codes}). I deleted your reply without using it. Send it again with the request code in front, for example: {first} and the digits.",
    siteLostLink:
      "Vault: I lost the connection to the vault; the site code request can no longer be answered here. The agent must try the login again.",
    denied: "Vault: request {code} denied. Nothing was approved.",
    expired: "Vault: request {code} expired without approval. Nothing was approved.",
    deniedElsewhere: "Vault: request {code} was denied (from the terminal). Nothing was approved.",
    ambiguous:
      "Vault: more than one request is open ({codes}). I discarded your reply without using it. Reply again with the request code in front, for example: {first} and the 6 digits, or deny {first}.",
    unreachable:
      "Vault: I could not reach the vault just now. If you still want to approve request {code}, use the terminal: agent-vault approve {code}",
    lostLink:
      "Vault: I lost the connection to the vault; open requests can no longer be approved here. If you still need to, use the terminal: agent-vault pending and agent-vault approve.",
    panic:
      "Vault: panic activated. Everything revoked; new requests are refused until you re-enable it from the terminal.",
    panicBlocked: "Vault: the vault is in panic mode. Re-enable it from the terminal with a code.",
  },
  watchDoctor: {
    name: "Watches",
    couldNotRead: "could not read the watch tables: {reason}",
  },
  assistantParts: {
    ownerWords: {
      exact: "I took your message exactly as you wrote it.",
      earlier: "I took {what} from {when}, {how}{images}.",
      whatVoiceOne: "your voice note",
      whatVoiceMany: "your voice notes",
      whatTypedOne: "your message",
      whatTypedMany: "your messages",
      howTranscript: "from the transcript",
      howExact: "exactly as you wrote it",
      withImageOne: ", with the image attached",
      withImagesMany: ", with the {count} images attached",
    },
    relayRefusal: {
      rateLimited: "That session's box received too many notes in the last hour. Try again shortly.",
      bodyTooLong: "Your message exceeded the box size limit ({max} characters). Send it in parts.",
      contextTooLong:
        "The context I was going to send along exceeded the box size limit, so I did not send it. Try again.",
      generic: "I could not leave your message in the session's box right now.",
    },
    cards: {
      noLongerOpen: "That card is no longer open.",
      lateDiscarded: "Okay, I discarded the late messages.",
      lateNothingLeft: "There was nothing left to discard.",
      lateListing: "Okay, I'll list what I would do with each one so you can choose.",
      lateHandling: "Okay, I'll handle the late messages now.",
      keptSchedule: "Okay, I kept the new schedule.",
      notResent: "Okay, I did not resend anything.",
    },
    codeRequestReplaced:
      "The code request I made earlier was replaced by this new one. Only the code from the most recent request is valid.",
    watchRead:
      "If it doesn't read the note within {minutes} min, I'll try to wake it again and, if it still doesn't, I'll let you know.",
    openList: {
      cannotChange: "I cannot change the list from here right now. Ask through the maintenance session.",
      askCode:
        'I will ask for the authenticator code to add the session "{session}" to the list. With the code, I will open it in VS Code so it can read the note.',
    },
    resend: {
      notFound: "I could not find that note among the rejected ones.",
      ambiguous: "More than one note starts with that id; use the full id (wa inbox rejected).",
      notVerifiable:
        "That note cannot be resent: the daemon signature does not match, so it cannot be confirmed that it came from you.",
      alreadyResent: "That note was already resent.",
      rateLimited: "That session's box reached its hourly note limit; try again in a little while.",
      couldNotResend: "I could not resend that note ({reason}).",
      resent: "I resent the note from {when}. {note}",
    },
    move: {
      tookOut: 'I took the note out of the session "{session}" before it read it. {base}',
      alreadyRead: 'The session "{session}" had already read the note, so I sent a copy. {base}',
    },
    quoteRedirected:
      'You replied to a report from the session "{to}", so I passed your message to it, not to "{from}". If you meant "{from}", tell me and I will move it.',
    correctionHint: "If that was not the right session, tell me which one and I will pass the note to it.",
  },
} as const;
