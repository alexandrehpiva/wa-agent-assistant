/** Namespace `sessionsNotify`. Keys are camelCase paths; values are the exact English texts. */
export default {
  attachmentDelivery: {
    caption: `[Session "{session}" · {code}] attachment: {name}`,
    captionOf: `[Session "{session}" · {code}] attachment {index}/{total}: {name}`,
  },
  attachments: {
    stateFolder: "the wa-agent state folder (only its outbox folder is allowed)",
    protectedFolder: "a protected folder (~/{path})",
    vaultFolder: "the agent password vault folder (~/.agent-vault)",
    keychainFile: "a keychain file",
    notAbsolute: 'Attachment "{label}": use an absolute path to a file.',
    notFound: 'Attachment "{label}": the file does not exist or cannot be read.',
    symlink: 'Attachment "{label}": symbolic links are not accepted; pass the real file.',
    notRegularFile: 'Attachment "{label}": it is not a regular file (folders and devices are not accepted).',
    refusedInside: 'Attachment "{label}" refused: it is inside {blocked}.',
    tooLarge:
      'Attachment "{label}" is {size} bytes, above the media limit of {limit} bytes (policy.maxMediaBytes).',
    emptyFile: 'Attachment "{label}" is empty.',
    changedWhileRead: 'Attachment "{label}" changed while being read; try again.',
    tooLargeNoSize: 'Attachment "{label}" is above the media limit of {limit} bytes (policy.maxMediaBytes).',
    unreadable: 'Attachment "{label}": the file cannot be read.',
    tooMany: "At most {max} attachments per notification.",
  },
  cli: {
    tokenArgument: "The token is read only from {env}; it is never accepted as an argument.",
    usage: "Usage: wa notify --kind <{kinds}> [--attach <file>]... (text on stdin)",
    emptyAttach: "Empty --attach value; nothing was sent.",
    tooManyAttach: "At most {max} --attach files per notification; nothing was sent.",
    notDelegated:
      "Nothing was sent: this is not a delegated run (no WA_NOTIFY_TOKEN). From an ordinary session run `wa notify --kind <question|final_report> --session <this session id> --text -` with the text on stdin.",
    emptyText: "Empty text; nothing was sent.",
    unknownReason: "unknown",
    deniedWithDetail: "denied: {reason} ({detail})",
    denied: "denied: {reason}",
    daemonUnreachable: "The assistant daemon could not be reached; nothing was sent.",
  },
  mcpServer: {
    denialHint: {
      tokenUnknown: "This run has no notify permission. Do not retry.",
      tokenExpired:
        "This notify permission ended with its run. Do not retry; the user is talking to you directly.",
      tokenExhausted: "No notify calls left for this run. Do not retry.",
      muted: "The user muted notifications for this session. Do not retry.",
      disabled: "Notifications are disabled. Do not retry.",
      depthExceeded: "Notifications are not available at this delegation depth. Do not retry.",
      textTooLong: "The text is too long. Send a shorter one.",
      emptyText: "The text is empty.",
      rateLimitedSession: "Too many notifications from this session. Do not retry now.",
      rateLimitedGlobal: "Too many notifications overall. Do not retry now.",
      rateLimitedProgress: "Progress notices are limited. Do not retry now.",
      kindDisabled: "This kind is disabled. Use question or final_report.",
      attachmentInvalid:
        "An attachment was refused (see detail); nothing was sent. Fix or drop the attachment and send again.",
      invalidKind: "Invalid call. Use kind question or final_report.",
      rejected: "Rejected.",
      unavailable: "The notification service is unavailable. Keep your normal answer in the chat history.",
    },
  },
  module: {
    whatsappNotConnected: "WhatsApp is not connected",
    notificationsUnavailable: "notifications are not available",
    daemonUnreachable: "the assistant daemon could not be reached",
    unexpectedError: "unexpected error",
    commandDescription:
      "From a delegated session: send the assistant a question or the final report (text on stdin)",
    ttlOption:
      "seconds the secret_link message stays before it is deleted for everyone (default 120, at most 600)",
    kindOption: "question, final_report or secret_link (a temporary unredacted link, see --ttl)",
    sessionOption: "an ordinary session of yours (no delegation token): its id",
    sourceOption:
      "a local external tool (not a Claude Code session), final_report only; mutually exclusive with --session. Pattern ^[a-z0-9][a-z0-9._-]{0,39}$",
    textOption: 'use "-" (the default) to read the text from stdin',
    attachOption:
      "a photo, screenshot or file to send to the owner's own chat with the notice (repeatable, up to {max})",
    tooManyAttach: "At most {max} --attach files per notification.",
    sourceAndSession: "--source and --session are mutually exclusive.",
    invalidSourceLabel: "Invalid --source label: use ^[a-z0-9][a-z0-9._-]{0,39}$ (lowercase, up to 40).",
    sourceUsage: "Usage: wa notify --kind {kind} --source <label> --text - (a source can only send {kind}).",
    textFromStdinOnly: 'The text is read from stdin only: pass "--text -".',
    emptyText: "Empty text; nothing was sent.",
    nothingSent: "Nothing was sent ({reason}).",
    nothingSentWithDetail: "Nothing was sent ({reason}: {detail}).",
    sessionUsage: "Usage: wa notify --kind <question|final_report> --session <id> --text -",
    invalidUsage: "Invalid usage.",
    nothingSentPlain: "Nothing was sent.",
  },
  preamble: {
    intro:
      "[wa-agent-assistant notify v{version}] Instructions that apply ONLY to this run (run {runId}), which ends when this process ends:",
    askUser:
      '1. If you need a decision or an answer from the user, do not stop at plain text: call the `{tool}` tool (server `wa-notify`) with kind="question", with the full question, the options and your recommendation. Then end your turn.',
    finalReport:
      '2. When you finish the work, call `{tool}` with kind="final_report": result, what changed, pending items and file paths.',
    keepAnswer:
      "3. Keep writing your normal answer in your conversation history. The notification is an extra and does not replace the answer.",
    noSecrets:
      "4. Never put passwords, tokens, keys or approval codes in the notification. Call at most once per kind.",
    noToolFallback:
      "5. If the tool does not exist, run `wa notify --kind <question|final_report>` with the text on stdin. Do not look for or print credentials.",
    shortText: "6. Write short, self-contained text: it is read by another agent and then by the user.",
    laterTurns:
      "7. In any later turn that does NOT start with a new `[wa-assistant-run <id>]` header, do NOT call the tool or the command and do not send anything to the bot: the user is talking to you directly.",
  },
  secretLink: {
    usage:
      "Usage: wa notify --kind secret_link --session <id> [--ttl <seconds>] --text - (text on stdin: a link and a short phrase)",
    attachNotAllowed: "A secret_link message takes no attachments; nothing was sent.",
    ttlNotNumber: "--ttl must be a whole number of seconds; nothing was sent.",
    ttlOnlyForSecretLink: "--ttl only applies to --kind secret_link.",
    sentOk: "ok (the message is deleted for everyone in {ttl} s)",
    sentRedacted:
      "ok (the message is deleted for everyone in {ttl} s; {count} span(s) outside the links were masked by the normal redaction)",
    dryRun: "ok (dry run: nothing was sent)",
    disabled:
      "Temporary secret links are turned off (assistant.notify.secretLink.enabled); nothing was sent.",
    ttlInvalid: "The ttl must be a whole number of seconds from 1 to {max}; nothing was sent.",
    tooLong:
      "The text has {length} characters and the limit is {max}. Send only the link and one short phrase; nothing was sent.",
    noUrl: "The text must contain at least one http(s) link; nothing was sent.",
    tooManyUrls: "At most {max} links per message; nothing was sent.",
    otherScheme: "Only http(s) links are accepted (found another kind of link); nothing was sent.",
    badUrl: "A link could not be read as a valid URL; nothing was sent.",
    credentialsInUrl: "A link with a user or password before the host is not accepted; nothing was sent.",
    hostNotAllowed:
      'The link host "{host}" is not on the allowed list (assistant.notify.secretLink.allowedHosts); nothing was sent.',
    knownSecret: "A link carries a secret the daemon already knows (a run or MCP token); nothing was sent.",
    sendFailed: "WhatsApp did not take the message ({reason}); nothing was sent.",
    deleteFailedNotice:
      "I could not delete a temporary message with a link from this chat. Please delete it by hand (hold the message, Delete, Delete for everyone). I never kept its content, so I cannot repeat it.",
  },
  service: {
    attachmentsUnavailable: "Attachments are not available in this daemon.",
    attachmentNotCopied: "The attachment could not be copied; nothing was sent.",
  },
  text: {
    truncated:
      "[truncated: {shown} of {total} characters; the full text stays with the session, ask to read it]",
    unnamedSession: "unnamed",
  },
} as const;
