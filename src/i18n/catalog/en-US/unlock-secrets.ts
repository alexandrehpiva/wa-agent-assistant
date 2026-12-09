/** Namespace `unlockSecrets`. Keys are camelCase paths; values are the exact English texts. */
export default {
  codeTexts: {
    fallbackAction: "this",
    ask: {
      variant1:
        "To approve this ({action}) I need the confirmation code from your authenticator app, the 6-digit one. Can you send it?",
      variant2:
        "To approve this ({action}), send me the confirmation code shown in the authenticator app on your phone, the 6 digits.",
      variant3:
        "I need the confirmation code from your authenticator app to approve this ({action}). It's 6 digits, can you send it?",
      variant4:
        "Before I approve this ({action}), can you tell me the confirmation code from the authenticator app, the 6-digit one?",
      variant5:
        "Can you send me the confirmation code from your authenticator app? It's the 6 digits. It's to approve this: {action}.",
    },
    granted: {
      variant1: "Thanks, I deleted your message. Approved: {action}.",
      variant2: "Done, I deleted your message and approved: {action}.",
      variant3: "Nice, correct code. I deleted your message and approved: {action}.",
      variant4: "All set, it worked. I deleted your message and this is now approved: {action}.",
      variant5: "Thank you! I deleted your message and approved: {action}.",
    },
    wrong: {
      variant1:
        "That code didn't match. Can you check the app and send it again? You still have {attemptsLeft} attempts.",
      variant2: "Hmm, that code isn't right. Check the app and send it again ({attemptsLeft} attempts left).",
      variant3:
        "That wasn't what I expected. Try again with the code the app is showing right now? {attemptsLeft} left.",
      variant4:
        "That one didn't work. Take a look at the app and send the current code, you have {attemptsLeft} more chances.",
      variant5:
        "Wrong code, it happens. Send me what the app shows now; you can still try {attemptsLeft} more times.",
    },
    expired: {
      variant1: "That request is no longer waiting for a code. If you still want it, just ask me again.",
      variant2:
        "That request timed out and nothing is waiting for a code anymore. Ask me again if you still want it.",
      variant3: "There is no request waiting for a code here anymore. If you want, ask me again.",
      variant4:
        "That request was left behind and no longer expects a code. Let me know if you want to redo it.",
      variant5: "Oops, that request has expired. If you still need it, ask me again.",
    },
    locked: {
      variant1:
        "Too many wrong codes in a row, so I locked for {lockMinutes} minutes for safety. You can also unlock from the Mac.",
      variant2:
        "That was too many errors in a row. I will wait {lockMinutes} minutes before accepting another code, or you can unlock from the Mac.",
      variant3:
        "For safety I locked codes for {lockMinutes} minutes after the repeated errors. From the Mac you can unlock right away.",
      variant4:
        "Too many wrong codes in a row, so I paused for {lockMinutes} minutes. If it's urgent, unlock from the Mac.",
      variant5:
        "I stopped accepting codes for {lockMinutes} minutes because of the repeated errors. You can unlock again from the Mac.",
    },
    replayed: {
      variant1:
        "That code was already used. Wait for the app to show a new one (it changes every 30 seconds) and send that.",
      variant2: "I already used that one. Wait for the next code to show up in the app and send it.",
      variant3: "Repeated code: each one works only once. Wait for the app to change and send the new one.",
      variant4: "I already used that code, it only works once. When the app shows another one, send it.",
      variant5: "That number was already used. Grab the next one the app shows, within 30 seconds.",
    },
    revokeFailed: {
      variant1:
        "I couldn't delete your message with the code. The numbers are still in the chat, but they work only once and are already spent.",
      variant2:
        "I tried to delete the code you sent and couldn't. Can you delete it? It's no longer good for anything, it works only once.",
      variant3:
        "I couldn't delete your code message, the numbers are still in the chat. No risk: each code works only once.",
      variant4:
        "The code message stayed in the chat, I couldn't delete it. Delete it yourself if you can; it was already used and won't work again.",
      variant5:
        "Deleting the code you sent failed. It is still visible in the chat, but it was already used and is no longer valid.",
    },
    notEnrolled: {
      variant1:
        "I don't have your authenticator app set up yet. On the Mac, run the code setup command and scan the QR.",
      variant2:
        "Your authenticator app hasn't been set up with me yet. Do the setup on the Mac, scanning the QR, and ask me again.",
      variant3:
        "I couldn't find any authenticator app set up. Just set it up on the Mac (takes about 2 minutes) and ask me again.",
      variant4:
        "The confirmation code still needs to be set up on the Mac. After that I will accept the 6 digits here.",
      variant5:
        "Without an authenticator app set up I can't check the code. Set it up on the Mac and call me again.",
    },
    unavailable: {
      variant1:
        "I couldn't check the code right now, the Mac's password vault didn't respond. Try again in a little while.",
      variant2:
        "There was a problem reading what I need to check on the Mac. Try sending the code again in a little while.",
      variant3:
        "I couldn't verify right now because the Mac's password vault didn't open. Send me the code again in a moment.",
      variant4: "Something failed while checking the code on the Mac. Wait a bit and try again.",
      variant5:
        "I couldn't check the code this time (the Mac didn't allow access). Try again in a little while.",
    },
  },
  chatGrant: {
    ownTexts: {
      requestGone: {
        variant1: "That unlock request is no longer waiting for a code. If you still want it, ask me again.",
        variant2:
          "Time ran out and I have nothing waiting for the code anymore. Ask me again if you still want it.",
        variant3: "There is no unlock request waiting here anymore. If you want, ask me again.",
        variant4:
          "That request got left behind and no longer expects a code. Let me know if you want to redo it.",
        variant5: "Oops, that request ran out of time. If you still need it, just ask me again.",
      },
      notEnrolled: {
        variant1:
          "I don't have your authenticator app set up yet. On the Mac, run the code setup command and scan the QR.",
        variant2:
          "Your authenticator app hasn't been set up with me yet. Do the setup on the Mac, scanning the QR, and ask me again.",
        variant3:
          "I couldn't find any authenticator app set up. Just set it up on the Mac (takes about 2 minutes) and ask me again.",
        variant4:
          "The confirmation code still needs to be set up on the Mac. After that I'll accept the 6 digits here.",
        variant5:
          "Without an authenticator app set up I can't check the code. Set it up on the Mac and call me again.",
      },
      unavailable: {
        variant1:
          "I couldn't check the code right now, the Mac's password vault didn't respond. Try again in a moment.",
        variant2:
          "There was a problem reading what I need to check on the Mac. Send the code again in a moment.",
        variant3:
          "I couldn't verify right now because the Mac's password vault didn't open. Send me the code again shortly.",
        variant4: "Something failed while checking the code on the Mac. Wait a bit and try again.",
        variant5: "I couldn't check the code this time, the Mac didn't allow access. Try again in a moment.",
      },
      grantFailed: {
        variant1: "The code was right, but I couldn't unlock. Ask me again and I'll retry.",
        variant2: "I checked the code, but something prevented the unlock. Please ask me again.",
        variant3: "Right code, but the unlock didn't go through. Can you ask me again?",
        variant4: "The code worked, but I couldn't finish unlocking. Ask me once more.",
        variant5: "The code check passed, but the unlock failed. Ask me again and I'll redo it.",
      },
    },
    emptyList: {
      variant1: "Nothing is unlocked right now. All sessions ask for permission as usual.",
      variant2: "Nothing is unlocked at the moment: everything keeps asking for permission as usual.",
      variant3: "There is no bypass anywhere at the moment, everything keeps asking for permission.",
      variant4: "Nothing is unlocked for now, sessions keep asking before acting.",
      variant5: "No active unlock right now. Everything keeps asking for permission.",
    },
    nothingToRevoke: {
      variant1: "That one already had no bypass, so I changed nothing.",
      variant2: "There was no bypass on that one, I left it as it was.",
      variant3: "There was no active unlock here, nothing to remove.",
      variant4: "It already had no bypass, I didn't need to change anything.",
      variant5: "Nothing to remove: it already asked for permission as usual.",
    },
    allSessionsName: "all sessions",
    cardText:
      "Request to unlock bypass {what}{expiry}, made in a turn that read third-party content. If you asked for it, reply 1 and I'll ask for the authenticator code. If you didn't, ignore this.",
    cardOnAllSessions: "on all sessions",
    cardOnSession: 'on session "{name}"',
    cardNoExpiry: ", with no expiry",
    cardExpiry: ", {expiry}",
    unlocks: "the bypass {on}, {expiry}",
    cardNotOpen: "That unlock card is no longer open.",
    cardDeclined: "Alright, I did not request any unlock.",
    couldNotAsk: "I could not ask for the code right now.",
    requestNote:
      "The daemon already asked the owner for the authenticator code, naming the session and the expiry. End your turn with an EMPTY final answer (no text at all) unless the owner asked something else in this message; then answer only that. Never mention the code, never ask whether he wants it, never repeat the ask and never request it again until this one ends.",
    revokeConfirmed: "The daemon already confirmed this to the owner; do not repeat the confirmation.",
    revokeNotSent: "The confirmation could not be sent to the owner; tell him in your own words.",
    listHeader: "This is unlocked right now:\n{lines}",
    listNoExpiry: "with no expiry",
    listStillValid: "still valid {expiry}",
    refusals: {
      cardNotSent: "Could not send the confirmation card; nothing was asked.",
      confirmCardSent:
        "confirm_card_sent: this turn read third-party content, so for a wide unlock (all sessions or no expiry) the daemon sent the owner a numbered card; he answers 1 (or in his own words) and only then the daemon asks for the code. End your turn with an empty answer; never ask him to type anything.",
      notEnrolled: "The confirmation code is not set up; the owner was told how.",
      locked: "Confirmation codes are locked after repeated errors.",
      pendingExists:
        "Another unlock request is already waiting for its code. The owner was already asked for it: do not tell him it failed and do not ask again.",
      pendingReplaced:
        "Another confirmation request took the place of this one while it was being sent. The owner was told only the newest request counts: do not ask again until it ends.",
      codeNotSent: "Could not ask the owner for the code; nothing was requested.",
      taintedRun: "This run read untrusted content, so it cannot request an unlock.",
      noRun: "Only an assistant run can use this tool.",
      runUnknown: "This run is not active.",
      notOwnerRun: "Only a run started by the owner's own message in his chat may use this tool.",
      unknownSession: "No session matches that name or id.",
      ambiguousSession: "More than one session matches; ask the owner which one.",
      mainConversation: "The main assistant conversation can never be unlocked.",
      noExpiryOverCeiling:
        "expiry_over_ceiling: nothing was asked. An unlock with no expiry is above the owner's ceiling of {ceiling} minutes (assistant.unlock.maxExpiryMinutes). Pick a duration for this job of at most {ceiling} minutes, or tell the owner in one short sentence that the longest you can ask for is {expiry} and ask how long he wants.",
      expiryRequired:
        "expiry_required: nothing was asked. There is no default duration: every unlock needs one chosen for the job. If the owner gave a duration, pass it. If he asked for a job (research, download, a routine, a change), pass expiresInMinutes sized to that job (its size and nature, with a little slack). If there is no job context (he only asked to create or unlock a session), ask him in one short sentence for how long to leave it unlocked and call again with his answer.",
      expiryRequiredWithCeiling:
        "expiry_required: nothing was asked. There is no default duration: every unlock needs one chosen for the job. If the owner gave a duration, pass it. If he asked for a job (research, download, a routine, a change), pass expiresInMinutes sized to that job (its size and nature, with a little slack), at most {ceiling}. If there is no job context (he only asked to create or unlock a session), ask him in one short sentence for how long to leave it unlocked and call again with his answer.",
      expiryOverCeiling:
        "expiry_over_ceiling: nothing was asked. {minutes} minutes is above the owner's ceiling of {ceiling} minutes (assistant.unlock.maxExpiryMinutes). Call again with at most {ceiling} minutes if that is enough for the job; otherwise tell the owner in one short sentence that the longest you can ask for is {expiry}.",
    },
  },
  cli: {
    invalidExpires: 'Invalid --expires "{text}".',
    expiresHint: "Use a number and a unit: 30m, 24h or 7d.",
    bothTargetAndKind: "Give either a target or --kind, not both.",
    kindMustBeOneOf: "--kind must be one of: {kinds}.",
    targetRequired: "Give a session id, a routine id or --kind <kind>.",
    table: {
      empty: "(nothing is unlocked)",
      target: "target",
      granted: "granted",
      expires: "expires",
      channel: "channel",
      never: "never",
    },
    unlockDescription: "Choose when a session may run without permission questions (owner only)",
    helpAfter: `
An unlock lets ONE target (a session, a routine, or all runs of a kind) run with no permission check at
all. It is never inherited by forks, sub-delegations or runs the assistant wakes, and the main assistant
conversation can never be unlocked. Granting opens a confirmation dialog on this Mac. Revoking needs no
confirmation and stops the target's running process.

Examples:
  $ wa unlock grant 8f3c1d2e-0000-4000-8000-000000000000 --expires 24h
  $ wa unlock grant --kind delegated
  $ wa unlock list
  $ wa unlock revoke 8f3c1d2e-0000-4000-8000-000000000000
  $ wa unlock revoke --all`,
    grantDescription: "Unlock a session, a routine or a run kind (confirmation dialog on this Mac)",
    grantTargetArg: "session id (UUID) or routine id",
    grantKindOption: "unlock every run of a kind ({kinds})",
    grantExpiresOption: "30m, 24h or 7d (default: until revoked)",
    granted: "{marker}: unlocked (id {id}).",
    listDescription: "Show what is unlocked right now",
    revokeDescription: "Take an unlock away and stop the target's running process (no confirmation needed)",
    revokeRefArg: "unlock id or target id",
    revokeAllOption: "revoke every active unlock",
    revokeNeedsTarget: "Give an unlock id or target id, or --all.",
    nothingMatched: "Nothing matched.",
    revoked: {
      one: "Revoked {count} unlock.",
      other: "Revoked {count} unlocks.",
    },
    unsupported: "This client cannot reach the assistant modules.",
  },
  marker: {
    runKind: {
      delegated: "all sessions I open or continue for you from now on",
      vault: "all vault sessions I open for you from now on",
      sessions: "all sessions I open or continue for you, until you remove it",
      routine: "all routines",
      unknownKind: "all runs of kind {label}",
    },
    session: {
      plain: 'session "{name}" ({code})',
      on: 'on session "{name}" ({code})',
      of: 'of session "{name}" ({code})',
    },
    routine: {
      plain: 'routine "{name}" ({code})',
      on: 'on routine "{name}" ({code})',
      of: 'of routine "{name}" ({code})',
    },
    onTarget: "on {target}",
    ofTarget: "of {target}",
    expiry: {
      none: "with no expiry",
      minutes: {
        one: "for {count} minute",
        other: "for {count} minutes",
      },
      hours: {
        one: "for {count} hour",
        other: "for {count} hours",
      },
      days: "for {count} days",
    },
    dialog: {
      unlockValue: "run WITHOUT any permission check (--dangerously-skip-permissions)",
      expiresNever: "never (until revoked)",
      expiresIn: "in {minutes} min",
      inheritedValue: "no (not by forks, sub-delegations or notify-woken runs)",
    },
    request: {
      variant1: "To unlock bypass {on}, {when}, send me the 6-digit code from your authenticator app.",
      variant2: "To turn on bypass {on}, {when}, just send me the 6-digit code from the authenticator app.",
      variant3:
        "I'll remove the permission prompts (bypass) {of}, {when}. Send me the 6-digit code from the authenticator app.",
      variant4:
        "Unlocking bypass {on}, {when}. All I need is the 6-digit code your authenticator app is showing.",
      variant5:
        "To let {plain} run without asking anything (bypass), {when}, send me the 6-digit code from the authenticator app.",
    },
    grantedText: "bypass unlocked {expiry}. To remove it, just ask me to remove the bypass here.",
    revokedText: "bypass removed. From the next run on, it asks for permission again.",
  },
  service: {
    allSessionsName: "all sessions",
    noBypassMarker: "no bypass: {marker}",
    refusals: {
      onlyOwnerCli: "Only the owner CLI can grant an unlock here.",
      kindNotLaunched:
        'This daemon does not launch runs of kind "{kind}", so an unlock for it would do nothing.',
      runKindNever: "This kind of run can never be unlocked.",
      mainConversation: "The main assistant conversation can never be unlocked.",
    },
  },
  openCodeNote: {
    note: "The owner was already asked for the authenticator code by the daemon, so the bypass is waiting for him. Do not tell him it failed or was refused, do not ask him to repeat anything and do not open another request; at most say the code request is open.",
  },
} as const;
