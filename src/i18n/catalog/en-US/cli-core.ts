/** Namespace `cliCore`: the `wa` CLI output (command descriptions and help, doctor checks, status lines, prompts). */
export default {
  admin: {
    modeMustBeOneOf: "mode must be one of {modes}",
    groupConfirmationValues: 'groupSendConfirmation must be "always" or "off"',
    booleanRequired: '{key} must be true or false (got "{value}")',
    noneEntry: "(none)",
    noRecipients: "(none: nobody can receive messages)",
    rateLimits:
      "{perMinute}/min, {perHour}/h, {perDay}/day, {perChatPerMinute}/chat/min, jitter {jitterMin}-{jitterMax} ms",
    appliedToDaemon: "Applied to the running daemon.",
    daemonNotRunning: "The daemon is not running: the change applies when it starts.",
    policyDesc: "Show or change the safety policy (stored in config.json)",
    policyShowDesc: "Print the effective policy",
    policySetDesc: "Change one policy setting",
    policySetKeyArg: "setting name (see `wa policy --help`)",
    policySetValueArg: "new value (lists: comma separated or several values)",
    unknownSetting: 'Unknown policy setting "{key}".',
    validSettings: "Valid settings: {settings}",
    policyHelp: `
Modes: readonly (default, only reads) < interact (mark read, react, pin...) < draft (messages need confirmation) < send.
Sending also needs the recipient in allowedRecipients. Settings:
  {settings}

Examples:
  $ wa policy show
  $ wa policy set mode draft
  $ wa policy allow 5511999999999
  $ wa policy set rateLimits.perMinute 3
  $ wa policy set dryRun true`,
    policyAllowDesc: "Add recipients (phone numbers or JIDs) to the allowlist",
    recipientsArg: "phone numbers or JIDs",
    allowlistNow: "Allowlist now: {list}\n{note}",
    policyDisallowDesc: "Remove recipients from the allowlist",
    disallowArg: "entries exactly as listed by `wa policy show`",
    emptyList: "(empty)",
    auditDesc: "Show recent audit entries (metadata only, no message content)",
    auditLimitOpt: "how many entries",
    auditTimeHeader: "time",
    auditActorHeader: "actor",
    auditActionHeader: "action",
    auditChatHeader: "chat",
    auditOutcomeHeader: "outcome",
    auditDetailHeader: "detail",
    mcpDesc: "Print ready-to-paste MCP server config for Claude Code, Claude Desktop and Cursor",
    mcpClientOpt: "{clients} (default: all)",
    mcpExamples: "\nExamples:\n  $ wa mcp\n  $ wa mcp --client claude-code\n  $ wa mcp --json",
    mcpClientInvalid: "--client must be one of {clients}",
    mcpDevNote:
      "# Note: dist/ is not built, so this uses `npx tsx` on the sources. Run `pnpm build` for the faster form.",
  },
  alias: {
    aliasNote:
      "\nAliases are local to this machine and only you can change them (agents are denied). They fix names the phone's address book never shares with linked devices.",
    helpWithExamples: `{note}

Examples:
  $ wa alias set Beto 5511999999999
  $ wa alias set Mom "Maria Souza"
  $ wa alias list
  $ wa alias rm Beto`,
    aliasDesc: "Give local nicknames to chats and contacts (so `wa send text Beto ...` works)",
    setDesc: "Create or replace an alias (case- and accent-insensitive)",
    nicknameArg: "the nickname",
    chatArg: "JID, phone number or an existing chat/contact name (not another alias)",
    aliasNow: 'Alias "{alias}" now points to {jid}.',
    rmDesc: "Remove an alias",
    rmArg: "the nickname to remove",
    removed: 'Alias "{alias}" removed.',
    listDesc: "List aliases",
    aliasHeader: "alias",
    jidHeader: "jid",
    createdHeader: "created",
  },
  daemon: {
    daemonDesc: "Manage the local wa daemon that owns the WhatsApp session",
    daemonHelp: `
The daemon starts automatically when a command needs it. Use these commands to control it explicitly.

Examples:
  $ wa daemon start
  $ wa daemon status --json
  $ wa daemon logs -n 100
  $ wa daemon stop`,
    startDesc: "Start the daemon in the background",
    alreadyRunning: "Daemon already running (pid {pid}).",
    started: "Daemon started (pid {pid}).",
    stopDesc: "Stop the daemon (the WhatsApp session stays linked)",
    stopped: "Daemon stopped.",
    wasNotRunning: "Daemon was not running.",
    restartDesc: "Stop and start the daemon",
    restarted: "Daemon restarted (pid {pid}).",
    statusDesc: "Show whether the daemon is running",
    running: "Daemon running (pid {pid}, version {version}).",
    notRunning: "Daemon not running. Start it with `wa daemon start`.",
    logsDesc: "Print the last lines of daemon.log",
    logsLinesOpt: "number of lines",
    logEmpty: "(log is empty)",
    runDesc: "Run the daemon in the foreground (internal)",
  },
  doctorAccept: {
    unknownWarning: 'Unknown warning "{id}". Acceptable: {ids}.',
    decidedOnInvalid: '--decided-on must be YYYY-MM-DD, got "{value}".',
    acceptDesc: "Record that a doctor warning is already decided (no id: list what can be accepted)",
    acceptIdArg: "warning to accept: {ids}",
    decidedOnOpt: "day of your decision, YYYY-MM-DD (default: today)",
    whatHeader: "what",
    acceptedOnHeader: "accepted on",
    noValue: "no",
    accepted: "{what} accepted (decision of {decidedOn}). Undo: wa doctor revoke {id}",
    revokeDesc: "Undo an accepted doctor warning (it shows up again)",
    revokeIdArg: "warning to revoke: {ids}",
    revoked: "{what}: acceptance revoked.",
    cannotReachModules: "This client cannot reach the assistant modules.",
  },
  group: {
    adminNote:
      '\nGroup administration needs policy mode `send` and `allowGroups` on. With `groupSendConfirmation` "always" (default) each change waits for the owner\'s yes on WhatsApp; with "off" the group must be in the allowlist (`wa policy show`).',
    helpWithExamples: `{note}

Examples:
  $ wa group Family                       # same as: wa group info Family
  $ wa group create "Trip" 5511999999999 5511988887777
  $ wa group add Trip 5511977776666
  $ wa group invite Trip`,
    groupDesc: "Inspect and administer a group (list groups with `wa groups`)",
    infoDesc: "Show a group's subject, settings and participants",
    createDesc: "Create a group (notifies every participant)",
    subjectArg: "group name",
    participantsArg: "phone numbers or JIDs",
    created: "Group created.\n{group}",
    skipConfirmOpt: "skip the confirmation prompt",
    removeConfirm: "Remove {count} participant(s) from {chat}?",
    addDesc: "Add participants to a group",
    removeDesc: "Remove participants from a group",
    promoteDesc: "Make participants admins",
    demoteDesc: "Remove admin rights from participants",
    addedParticipants: "Added {count} participant(s).",
    removedParticipants: "Removed {count} participant(s).",
    promotedParticipants: "Promoted {count} participant(s).",
    demotedParticipants: "Demoted {count} participant(s).",
    renameDesc: "Change the group subject",
    chatArg: "group JID or name",
    newSubjectArg: "new group name",
    renamed: "Group renamed.",
    describeDesc: "Change the group description",
    newDescriptionArg: "new description",
    described: "Group description updated.",
    leaveDesc: "Leave a group (destructive: rejoining needs a new invite)",
    leaveConfirm: "Leave group {chat}?",
    left: "You left the group.",
    inviteDesc: "Print the group invite link (treat it as a secret)",
  },
  ninerouter: {
    nineDesc: "Manage the local 9router API key used by assistant.backends openai-http",
    keyDesc: "API key stored only in the macOS Keychain",
    setDesc: "Save the 9router API key (hidden typing; never stored in config.json)",
    setHelp: `
Run in your own terminal. The key is read with hidden input and written to the Keychain only.

Example:
  $ wa 9router key set`,
    setNeedsTerminal: "wa 9router key set needs an interactive terminal.",
    setRunYourself: "Run it yourself so the key is never captured by an agent transcript or a log.",
    pasteKey: "Paste the 9router API key (input hidden): ",
    noKeyEntered: "No API key entered; nothing was saved.",
    keySaved: "9router API key saved in the Keychain (wa-agent-assistant.9router).",
    keySavedFile: "9router API key saved in the secrets file.",
    statusDesc: "Report whether a 9router API key is stored (never prints the key)",
    storedLabel: "stored",
    yes: "yes",
    no: "no",
    removeDesc: "Remove the 9router API key from the Keychain",
    noKeyStored: "No 9router API key is stored.",
    removeConfirm: "Remove the 9router API key from the Keychain?",
    aborted: "Aborted: nothing was changed.",
    keyRemoved: "9router API key removed from the Keychain.",
    removeConfirmFile: "Remove the 9router API key from the secrets file?",
    keyRemovedFile: "9router API key removed from the secrets file.",
  },
  session: {
    statusDesc: "Show the connection state, account and active policy mode",
    statusHelp: "\nExamples:\n  $ wa status\n  $ wa status --json",
    stateLabel: "State",
    accountLabel: "Account",
    policyModeLabel: "Policy mode",
    dryRunSuffix: " (dry-run)",
    lastConnectedLabel: "Last connected",
    messagesStoredLabel: "Messages stored",
    versionLabel: "Version",
    loginLabel: "Login",
    loginPending: "pending: run `wa login`",
    loginDesc: "Link this machine to WhatsApp: shows a QR code to scan (or a pairing code with --phone)",
    phoneOpt: "get an 8-character pairing code for this number instead of a QR",
    noWaitOpt: "print the QR/code and return without waiting for the scan",
    timeoutOpt: "how long to wait for the scan",
    loginHelp: `
On your phone: WhatsApp > Settings > Linked devices > Link a device.

Examples:
  $ wa login
  $ wa login --phone 5511999999999
  $ wa login --json            # machine-readable, does not wait`,
    alreadyConnected: "Already connected.",
    pairingCode:
      "\nPairing code: {code}\nEnter it in WhatsApp > Linked devices > Link with phone number instead.",
    connectedAs: "\nConnected as {account}.",
    yourAccount: "your account",
    qrRefreshed: "\nThe QR code was refreshed:\n{qr}",
    timedOut: "Timed out waiting for the QR scan.",
    runLoginAgain: "Run `wa login` again.",
    logoutDesc: "Unlink this device from your WhatsApp account (destructive)",
    purgeOpt: "also erase local chats, contacts, groups and messages (the audit log is kept)",
    logoutHelp:
      "\nA new QR scan is needed afterwards. Stored original messages are always erased; chat history stays unless --purge-data is given. Only you can run this: agents (MCP) are denied.\n\nExamples:\n  $ wa logout --yes\n  $ wa logout --yes --purge-data",
    purgeConfirm: "Unlink this device AND erase all local chats and messages?",
    logoutConfirm: "Unlink this device and end the WhatsApp session?",
    loggedOutPurged: "Logged out; local chats and messages were erased. Run `wa login` to link again.",
    loggedOut: "Logged out. Run `wa login` to link again.",
    doctorDesc: "Check Node version, state directory permissions, daemon and session",
    doctorFailed: "Some checks failed.",
    followArrows: "Follow the arrows above.",
    statusOk: "ok  ",
    statusWarn: "warn",
    statusFail: "FAIL",
  },
  totp: {
    totpDesc:
      "Set up and inspect the confirmation code (authenticator app) used to approve sensitive actions",
    setupDesc:
      "Enroll an authenticator app: shows a QR code once, stores the seed only in the macOS Keychain",
    setupForceOpt: "replace an existing enrollment (asks for confirmation)",
    setupHelp: `
Run it in your own terminal (it refuses when output is captured). Scan the QR code with any standard
authenticator app (SHA-1, 6 digits, 30 seconds). Prefer a device other than the phone that has WhatsApp:
then a stolen phone alone is not enough. The seed is shown only once: terminal scrollback keeps it.

Example:
  $ wa totp setup`,
    setupNeedsTerminal: "wa totp setup needs an interactive terminal.",
    setupRunYourself:
      "Run it yourself in a terminal window: the seed must never be printed where an agent or a log can read it.",
    alreadyEnrolled: "An authenticator is already enrolled.",
    useForce: "Use --force to replace it (the old authenticator entry stops working).",
    replaceConfirm: "Replace the existing authenticator enrollment?",
    aborted: "Aborted: nothing was changed.",
    scanQr: "Scan this QR code with your authenticator app:\n",
    typeKey: "Or type the key by hand: {key}",
    otpauthUri: "otpauth URI: {uri}",
    shownOnce:
      "\nThis is shown only once, and your terminal scrollback keeps it: clear it when you are done.\nBest practice: use a device other than the phone that has WhatsApp.\n",
    typeCode: "Type the 6-digit code now shown by the app: ",
    codeNoMatch: "That code does not match. Check the clock on both devices and try again.",
    notStoredMismatch: "The confirmation code did not match; nothing was stored.",
    rerunSetup: "Run `wa totp setup` again.",
    keychainFailed: "Could not store the seed in the macOS Keychain; nothing was enrolled.",
    keychainFailedFile: "Could not store the seed in the secrets file; nothing was enrolled.",
    rerunSetupNewQr: "Run `wa totp setup` again to get a new QR code.",
    enrolled: "Done: the authenticator is enrolled. The seed lives only in the macOS Keychain.",
    enrolledFile: "Done: the authenticator is enrolled. The seed lives only in the protected secrets file.",
    unlockDesc: "Clear the lockout after too many wrong codes (run it yourself, in this terminal)",
    unlocked: "The confirmation code is unlocked; the wrong-code counter was cleared.",
    resetDesc: "Forget the enrolled authenticator (removes the seed from the Keychain; asks to confirm)",
    resetNeedsTerminal: "wa totp reset needs an interactive terminal.",
    resetConfirm: "Remove the authenticator enrollment? Phone grants stop working.",
    resetDone: "Done: the authenticator was removed. Run `wa totp setup` to enroll again.",
    statusDesc: "Show whether the authenticator is enrolled and whether it is locked",
    enrolledLabel: "Enrolled",
    enrolledNo: "no (run `wa totp setup`)",
    lastAcceptedLabel: "Last accepted",
    lockedLabel: "Locked",
    lockedNo: "no",
    lockedUntil: "until {time}",
    wrongCodesLabel: "Wrong codes in a row",
    yes: "yes",
  },
  context: {
    confirmationRequired: "Confirmation required: {question}",
    rerunWithYes: "Re-run with --yes to confirm non-interactively.",
    aborted: "Aborted: nothing was changed.",
    policyDeniedHint:
      "The safety policy blocks this. See it with `wa policy show`; change it with `wa policy set mode <readonly|interact|draft|send>` (and `wa policy allow <number>` for recipients).",
    notConnectedHint: "Check `wa status`; if it says logged out or awaiting login, run `wa login`.",
    loggedOutHint: "The session was unlinked. Run `wa login` and scan the QR code again.",
    ambiguousChatHint: "Several chats match that name: repeat the command with the JID or phone number.",
    notFoundHint: "Check the identifier with `wa chats`, `wa contacts <name>` or `wa messages <chat>`.",
    rateLimitedHint: "Wait before sending again; limits are shown by `wa policy show`.",
    daemonUnavailable: "Cannot reach the wa daemon.",
    daemonUnavailableHint: "Run `wa daemon start`, or `wa doctor` to diagnose.",
  },
  daemonDoctor: {
    supervisor: "Daemon supervisor",
    noLaunchAgent: "no LaunchAgent; daemon pid {pid}",
    launchdPid: "launchd (pid {pid})",
    unloaded: "the LaunchAgent is unloaded",
    jobNotRunning: "the launchd job is not running",
    jobPid: "the launchd job is pid {jobPid}",
    outsideLaunchd:
      'the daemon answering the socket (pid {pid}) runs outside launchd; {job}. A build and "{kick}" do not reach it.',
    stopAndLoad:
      "Stop it (kill {pid}) and load the job: launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/{label}.plist",
    restartJob:
      'Restart the launchd job ("{kick}"): the launchd daemon asks the stray one to exit and takes over. Or stop it yourself: kill {pid}.',
    buildName: "Daemon build",
    olderBuild: "the running daemon is older than dist/ (daemon {what} {loadedAt}, dist built {builtAt})",
    whatBuilt: "built",
    whatStarted: "started",
    restartNewBuild: "Restart it so it loads the new build: {kick}",
    currentBuild: "daemon runs the current build ({time})",
  },
  doctor: {
    groupSends: "Group sends",
    groupsDenied: "groups denied (policy.allowGroups is false)",
    conditionalRelease:
      "conditional release: a group must be in allowedRecipients (added one by one with the authenticator code); every send or change in it, from any actor (assistant, MCP sessions, CLI), waits for your answer to a WhatsApp card (1 yes, 2 no, or an adjustment), except the groups in policy.groupsWithoutConfirmation, which send with no card ({groups} now); cards expire in 15 minutes and groups are denied while the assistant is off; the group assistant answers only in its configured groups and sends through this same rule",
    conditionalReleaseFix:
      "Nothing to fix if this is what you want. To go back to the old rule (allowlisted groups, no card), run `wa policy set groupSendConfirmation off` (human gate); to deny groups, `wa policy set allowGroups false`.",
    groupsWithoutConfirmation:
      "groups in allowedRecipients receive sends from any actor with no per-message confirmation (policy.groupSendConfirmation is off)",
    groupsWithoutConfirmationFix:
      "Run `wa policy set groupSendConfirmation always` to confirm each group send on WhatsApp.",
    groupModelRuns: "Group assistant model runs",
    assistantRuns: "Assistant runs",
    databaseEncryption: "Database encryption",
    assistantChecks: "Assistant checks",
    nodeNeeds: "{version} (need >= {min})",
    installNode: "Install Node {min} or newer.",
    stateDirectory: "State directory",
    missingDir: "{dir} does not exist yet",
    createdOnFirstStart: "It is created on first `wa daemon start` or `wa login`.",
    dirMode: "{dir} has mode {mode} (expected 0700)",
    configMode: "mode {mode} (expected 0600)",
    notCreatedYet: "not created yet (defaults apply)",
    daemon: "Daemon",
    notRunning: "not running",
    startOnDemand: "Run `wa daemon start` (it also starts on demand).",
    running: "running",
    supervisor: "Daemon supervisor",
    whatsappSession: "WhatsApp session",
    connectedAs: "connected as {account}",
    unknownAccount: "unknown",
    waitAndStatus: "Wait a few seconds and run `wa status` again.",
    loginScan: "Run `wa login` and scan the QR code.",
    seeLogs: "Run `wa daemon logs` to see why.",
    policy: "Policy",
    policyDetail: "mode {mode}{dryRun}{readonlyNote}",
    dryRunSuffix: " (dry-run)",
    readonlyNote: " - agents can only read",
    groupRunsLine: "{name}: {hour} in the last hour ({silent} burst(s) with no reply), {day} in 24 hours",
    groupRunsSummary: "{parts}; counted only, no limit applies",
  },
  mcpConfig: {
    claudeCodeWhere: "Run this command once in your terminal",
    desktopWhere: "Merge into {location}, then restart Claude Desktop",
    cursorWhere: "Merge into {location}",
    desktopLocation:
      "~/Library/Application Support/Claude/claude_desktop_config.json (macOS) or %APPDATA%\\Claude\\claude_desktop_config.json (Windows)",
    cursorLocation: "~/.cursor/mcp.json (global) or .cursor/mcp.json (per project)",
  },
  parse: {
    invalidValue: 'Invalid value for {flag}: "{text}"',
    isoHint: 'Use an ISO date (2026-11-20T10:00), epoch ms, or a relative time like "2h" or "3d".',
    invalidDuration: 'Invalid duration for {flag}: "{text}"',
    durationHint: 'Use values like "30m", "8h", "1d", "1w" or "forever".',
    positiveInt: '{flag} must be a positive integer (got "{text}")',
    nonNegativeInt: '{flag} must be a non-negative integer (got "{text}")',
    mustBeNumber: '{name} must be a number (got "{text}")',
  },
  program: {
    programDesc: "Give AI agents (and yourself) safe, auditable access to WhatsApp Web from the terminal",
    jsonOpt: "machine-readable JSON output",
    homeOpt: "state directory (default: $WA_AGENT_HOME or ~/.wa-agent)",
    runWithHelp: "(run with --help for usage)",
    programHelp: `
Getting started:
  $ wa login                  link your phone (scan the QR code)
  $ wa chats --unread         see what is waiting
  $ wa messages Maria         read a conversation
  $ wa mcp                    config to plug this into Claude Code / Desktop / Cursor

Safe by default: only reading is allowed until you change the policy (wa policy show).
Exit codes: 0 ok, 1 error, 2 usage, 3 denied by policy, 4 not connected / daemon down.`,
    errorLine: "error: {message}",
    hintLine: "hint: {hint}",
  },
  render: {
    justNow: "just now",
    minutesAgo: "{minutes}m ago",
    hoursAgo: "{hours}h ago",
    yesterday: "yesterday",
    daysAgo: "{days}d ago",
    noName: "(no name)",
    chatHeader: "chat",
    jidHeader: "jid",
    unreadHeader: "unread",
    lastHeader: "last",
    flagsHeader: "flags",
    previewHeader: "preview",
    flagPinned: "pin",
    flagArchived: "arch",
    flagMuted: "mute",
    none: "(none)",
    noMessages: "(no messages)",
    me: "me",
    flagEdited: "edited",
    flagDeleted: "deleted",
    flagStarred: "starred",
    description: "Description: {description}",
    owner: "Owner: {owner}   Only admins send: {announce}   Only admins edit: {restrict}",
    yes: "yes",
    no: "no",
    participants: "Participants ({count}):",
  },
  runtime: {
    /** Yes/no question: the hint shown after it, and the two words that mean yes (short and long, any case). */
    confirmHint: "[y/N]",
    confirmYesShort: "y",
    confirmYesLong: "yes",
    promptCodeWords: "To {words}, type the 6-digit code from your authenticator app: ",
    codeNotWorked: "That code did not work. Type the next 6-digit code: ",
    daemonExitNotice: "wa daemon: {message} Exiting with code 0; the other daemon keeps running.",
    strayTakeover:
      "wa daemon (launchd): a stray daemon outside launchd (pid {holder}) holds the lock; asked it to exit (SIGTERM) and taking over.",
    assistantRuns: "Assistant runs",
    seeTrace: "See them with `wa agent trace list`.",
    noTerminalPolicy:
      "No terminal: if the change loosens the policy, the code is requested from the account owner on WhatsApp and this command waits for the answer (up to 10 minutes).\n",
    assistantName: "Assistant",
    disabled: "disabled (assistant.enabled is false)",
    ffmpegNotFound: "ffmpeg not found",
    tempoSuffix: "; tempo {factor}x",
    transcriberDetail: "{kind}: {detail}{tempo}",
    bypassName: "Bypass settings",
    bypassNoRecord: "no bypass grant has a settings record",
    grantsUnchanged: "{count} grant(s), settings unchanged",
    settingsDrift: "Claude settings changed since the bypass was granted: {drift}",
    settingsDriftFix:
      "Review the changed settings (hooks, permissions). If they are yours, run `wa unlock revoke` and grant again to record the new state.",
    launchdLockUnconfirmed:
      "launchd daemon: another process (pid {holder}) holds the daemon lock and could not be confirmed as a wa daemon of {stateDir}; exiting non-zero so launchd retries.",
    launchdStrayNotStopped:
      "launchd daemon: the stray daemon (pid {holder}) did not stop within {ms} ms; exiting non-zero so launchd retries.",
  },
} as const;
