/** Namespace `cliData`. Keys are camelCase paths; values are the exact English texts. */
export default {
  actions: {
    chatArg: "JID, phone number or name",
    messageId: "message id",
    readDescription: "Mark a chat (or specific messages) as read; the sender may see blue ticks",
    readMessageIds: "specific message ids; omit to mark the latest incoming ones",
    readHelp: "\nNeeds policy mode interact or higher.\n\nExample:\n  $ wa read Maria",
    readDone: "Marked as read.",
    reactDescription: "React to a message with an emoji (empty string removes your reaction)",
    reactEmojiArg: 'emoji, or "" to remove',
    reactHelp:
      '\nNeeds policy mode interact or higher.\n\nExamples:\n  $ wa react Maria 3EB0A1B2C3 "👍"\n  $ wa react Maria 3EB0A1B2C3 ""',
    reacted: "Reacted {emoji}.",
    reactionRemoved: "Reaction removed.",
    starDescription: "Star a message (use --off to unstar)",
    unstarOption: "unstar instead",
    unstarred: "Unstarred.",
    starred: "Starred.",
    pinDescription: "Pin a chat to the top (use --off to unpin)",
    unpinOption: "unpin instead",
    unpinned: "Unpinned.",
    pinned: "Pinned.",
    muteDescription: "Mute a chat for a duration, or unmute it with --off",
    muteForOption: '30m, 8h, 1d, 1w or "forever"',
    unmuteOption: "unmute instead",
    muteHelp: "\nExamples:\n  $ wa mute Family --for 1d\n  $ wa mute Family --off",
    unmuted: "Unmuted.",
    muted: "Muted for {duration}.",
    archiveDescription: "Archive a chat (use --off to unarchive)",
    unarchiveOption: "unarchive instead",
    unarchived: "Unarchived.",
    archived: "Archived.",
    typingDescription: 'Show "typing..." (or "recording...") in a chat; the other person sees it',
    typingStateInvalid: "state must be one of {states}",
    typingState: "Typing state: {state}.",
  },
  dbModule: {
    databaseEncryptionName: "Database encryption",
    couldNotCheck: "could not check: {error}",
  },
  db: {
    description: "Encryption at rest of the local databases (SQLCipher 4, key in the macOS Keychain)",
    statusDescription:
      "Show the driver, the key (presence only), each database, the recovery key and FileVault",
    labelDriver: "Driver",
    labelKey: "Key",
    labelDatabase: "Database {name}",
    labelRecoveryKey: "Recovery key",
    labelWhatsappSession: "WhatsApp session",
    labelFileVault: "FileVault",
    labelPlaintextBackups: "Plain-text backups",
    plaintextCopiesHeading: "Plain-text copies:",
    keyError: "error: {error}",
    keyPresent: "present (fingerprint {fingerprint})",
    keyAbsent: "absent",
    recoveryConfirmed: "confirmed {date}",
    recoveryNotConfirmed: "not confirmed",
    sessionPlainFolder: "plain folder auth/ ({count} files)",
    checkDriver: "Database driver",
    driverCipherDetail: "SQLite3 Multiple Ciphers (SQLCipher 4 format)",
    driverNodeDetail: "node:sqlite (WA_DB_DRIVER=node): encrypted databases cannot be opened",
    driverFix: "Unset WA_DB_DRIVER to use the driver with encryption.",
    checkKey: "Database key",
    keyErrorFix: "Unlock the login Keychain (log in to the Mac) and run `wa db status` again.",
    keyPresentDetail: "in the macOS Keychain (fingerprint {fingerprint})",
    keyAbsentDetail: "no key in the macOS Keychain: databases stay in plain text",
    keyAbsentFix:
      "See docs/SECURITY-MODEL.md (encryption at rest): `wa db key init`, then `wa db key recovery`.",
    databaseNotCreated: "not created yet",
    databaseEncrypted: "encrypted (SQLCipher 4), opens with the Keychain key",
    databasePlaintext: "plain text on disk",
    databasePlaintextFix:
      "Encrypt it with the daemon stopped: `wa db encrypt --dry-run`, then `wa db encrypt`.",
    databaseWrongKeyFix:
      "The Keychain key does not open this file: restore the right key with `wa db key restore`.",
    databaseOtherFix: "Run `wa db status` and see docs/SECURITY-MODEL.md (encryption at rest).",
    recoverySaved: "saved by the owner on {date}",
    recoveryNotConfirmedDetail: "not confirmed as saved for the current key",
    recoveryFix: "Run `wa db key recovery` in your own terminal and store the key in your password manager.",
    checkSessionStorage: "WhatsApp session storage",
    sessionEncrypted: "encrypted database (auth.sqlite)",
    sessionBothDetail: "auth.sqlite is used, but auth/ still has {count} plain file(s)",
    sessionBothFix: "Move auth/ away after checking the session works.",
    sessionPlainFolderDetail: "plain-text folder auth/ ({count} files)",
    sessionPlainFolderFix:
      "With the daemon stopped: `wa db auth encrypt --dry-run`, then `wa db auth encrypt`.",
    sessionNone: "no session yet",
    fileVaultAccepted: "off, accepted by you on {date}",
    fileVaultOff: "off: the whole disk is readable offline",
    fileVaultUnknown: "unknown",
    fileVaultFix:
      "Turn it on in System Settings > Privacy & Security > FileVault and keep its recovery key safe. If you decided to keep it off, record it with `wa doctor accept filevault` (undo with `wa doctor revoke filevault`).",
    backupSkipped: "{name} skipped ({reason})",
    backupsNone: "none in backups/",
    backupsDetail: "{count} SQLite file(s), {size} in backups/",
    backupsFix: "List them with `wa db status`; deleting them is up to you.",
    requireTty: "{what} needs an interactive terminal.",
    requireTtyFix:
      "Run it yourself in a terminal window: the key must never be printed where an agent or a log can read it.",
    reportTarget: "{name}: {outcome} ({before} -> {after}; {tables} tables, {rows} rows, {durationMs} ms)",
    reportTargetError:
      "{name}: {outcome} ({before} -> {after}; {tables} tables, {rows} rows, {durationMs} ms) error: {error}",
    verifiedBackup: "Verified backup (kept until you delete it): {dir}",
    dryRunNothingChanged: "Dry run: nothing in place was changed and the temporary copies were deleted.",
    keyDescription: "Manage the database key in the macOS Keychain",
    keyInitDescription: "Create the database key in the macOS Keychain (never printed)",
    keyAlreadyExists: "A database key already exists in the Keychain.",
    keyAlreadyExistsFix:
      "Nothing was changed. Use `wa db key recovery` to save it, or `wa db key restore` to replace it.",
    keyCreated:
      "Database key created in the macOS Keychain (fingerprint {fingerprint}).\nNext: run `wa db key recovery` in your own terminal and store the recovery key in your password manager.",
    keyRecoveryDescription: "Show the recovery key once (interactive terminal only) and confirm you saved it",
    noKeyYet: "There is no database key yet.",
    runKeyInitFirst: "Run `wa db key init` first.",
    recoveryIntro:
      'Recovery key of the local databases. Store it in your password manager (for example a Bitwarden\nsecure note named "wa-agent-assistant database recovery"). Anyone with it and a copy of the files can read them.\n',
    clearScrollback: "Clear the terminal scrollback after saving it.",
    confirmLastGroupPrompt: "Type the LAST group of 4 characters to confirm you saved it: ",
    recoveryMismatch: "That does not match: the recovery key is NOT marked as saved.",
    runItAgain: "Run it again.",
    recoveryMarked: "Recovery key marked as saved.",
    keyRestoreDescription: "Put the database key back in the Keychain from the recovery key (hidden input)",
    forceOption: "replace a different key that is already in the Keychain",
    restorePrompt: "Recovery key (input hidden): ",
    invalidRecoveryKey: "That is not a valid recovery key.",
    checkPasswordManager: "Check it in your password manager.",
    keychainAlreadyHolds:
      "The Keychain already holds this key (fingerprint {fingerprint}). Nothing was changed.",
    differentKeyInKeychain: "A different database key is in the Keychain.",
    forceOnlyIfSure:
      "Re-run with --force only if you are sure the databases were encrypted with the recovery key.",
    keyRestored: "Database key restored to the Keychain (fingerprint {fingerprint}).",
    convertEncryptDescription: "Encrypt the databases from a verified backup (the daemon must be stopped)",
    convertDecryptDescription:
      "Turn encrypted databases back into plain text (rollback; the daemon must be stopped)",
    dryRunOption: "do everything on temporary copies and change nothing in place",
    onlyMessagesOrAgentOption: "only one database: messages or agent",
    skipRecoveryOption: "encrypt even if the recovery key was not confirmed as saved (not recommended)",
    convertHelp: `
Steps per database: checkpoint, integrity check and row counts; verified backup in backups/pre-{direction}-<date>/;
a converted copy made from that backup and checked again; atomic swap; check through the real open path,
with automatic restore of the backup if it fails. The daemon must be stopped (\`wa daemon stop\`).

Examples:
  $ wa db {direction} --dry-run
  $ wa db {direction}`,
    driverNodeCannotConvert: "WA_DB_DRIVER=node cannot encrypt or decrypt.",
    unsetDriverRetry: "Unset WA_DB_DRIVER and retry.",
    unknownDatabase: 'Unknown database "{name}".',
    useMessagesOrAgent: "Use messages or agent.",
    useMessagesAgentOrAuth: "Use messages, agent or auth.",
    noDatabaseKeyInKeychain: "There is no database key in the Keychain.",
    recoveryNotConfirmedForKey: "The recovery key of the current key was not confirmed as saved.",
    recoveryFixSkipCheck: "Run `wa db key recovery` in your own terminal first (or --skip-recovery-check).",
    recoveryFixPlain: "Run `wa db key recovery` in your own terminal first.",
    backupDescription:
      "Consistent, verified copy of the databases while the daemon runs (encrypted when a key exists)",
    destOption: "new or empty folder for the copy (default: <state>/backups/db-<date>)",
    onlyMessagesAgentOrAuthOption: "only one database: messages, agent or auth",
    requireEncryptedOption: "fail instead of writing a plain-text copy when there is no key",
    backupHelp: `
The copy is read inside one read transaction (VACUUM INTO): the daemon keeps running and is not blocked.
Each file is reopened and checked (integrity_check, schema version, tables; exact row counts when the daemon
is stopped) and listed in manifest.json with its SHA-256. Encrypted databases give copies encrypted with the
same key; a plain-text database is encrypted in the copy when the Keychain has a key.
Output: one line per database, then "backup_dir=<path>"; with --json, the full report.

Examples:
  $ wa db backup
  $ wa --json db backup --dest ~/.wa-agent/backups/pre-restart-$(date +%Y%m%d-%H%M%S) --require-encrypted`,
    driverNodeCannotBackup: "WA_DB_DRIVER=node cannot make encrypted backups.",
    keychainError: "Keychain: {error}",
    unlockKeychainRetry: "Unlock the login Keychain and retry.",
    restoreDescription: "Put a `wa db backup` folder back (the daemon must be stopped)",
    yesOption: "do not ask for confirmation",
    restoreHelp: `
Checks every copy against manifest.json (SHA-256, integrity, row counts) before touching anything, moves the
current files to backups/pre-restore-<date>/, swaps atomically and checks again; on failure the current
files are put back. Messages received after the backup are lost from the local store.

Example:
  $ wa db restore ~/.wa-agent/backups/db-2026-11-23T20-00-00-000Z`,
    replaceConfirm: "Replace the current databases with this backup?",
    authDescription: "Move the WhatsApp session (auth/) into the encrypted auth.sqlite, or back",
    authEncryptDescription:
      "Import auth/ into an encrypted auth.sqlite, checked byte for byte (the daemon must be stopped)",
    authRollbackDescription:
      "Write the current session from auth.sqlite back to auth/ (the daemon must be stopped)",
    authDryRunOption: "do everything on a temporary copy and change nothing in place",
    authEncryptHelp: `
Every file of auth/ goes into auth.sqlite with its exact name and bytes; the copy is reopened and compared
file by file (SHA-256) before anything moves. Then auth/ is renamed to auth.plain-pre-cripto (deleting it is
the owner's decision) and an empty auth/ is left. Start the daemon and check it connects without a new QR.

Examples:
  $ wa db auth encrypt --dry-run
  $ wa db auth encrypt`,
    authRollbackHelp: `
Exports the CURRENT session from auth.sqlite (not the old plain folder, which may be stale) to auth/,
compares it byte for byte, and keeps the encrypted database in backups/auth-sqlite-<date>/.

Example:
  $ wa db auth rollback`,
    driverNodeCannotOpenAuth: "WA_DB_DRIVER=node cannot open auth.sqlite.",
  },
  read: {
    sinceSeqInvalid: "--since-seq must be a non-negative integer",
    cursorLine: "{messages}\n\ncursor: {cursor}  (pass it as --since-seq next time)",
    cursorLineWithNote:
      "{messages}\n\ncursor: {cursor}  (pass it as --since-seq next time)\n\nnote: {notice}",
    chatsDescription: "List chats, most recent first",
    limitChats: "how many chats (max 200)",
    unreadOption: "only chats with unread messages",
    kindChatsOption: "user | group | all",
    queryOption: "filter by name",
    cursorOption: "continue from a previous page",
    chatsHelp: "\nExamples:\n  $ wa chats --unread\n  $ wa chats -q family -n 5 --json",
    chatsKindInvalid: "--kind must be user, group or all",
    chatsMore: "{table}\n\nMore: wa chats --cursor {cursor}",
    chatDescription: "Show one chat",
    chatArg: "JID, phone number or name",
    messagesDescription: "Read the messages of a chat (shown oldest to newest)",
    limitMessages: "how many messages (max 200)",
    beforeOption: 'only older than: ISO date, epoch ms, or relative ("2h", "3d")',
    cursorMessagesOption: "continue from a previous page (never skips messages sharing a timestamp)",
    afterOption: "only newer than",
    fromMeOption: "only messages you sent",
    fromOthersOption: "only messages you received",
    kindOption: "only this kind ({kinds})",
    messagesHelp:
      "\nExamples:\n  $ wa messages Maria -n 20\n  $ wa messages 5511999999999 --after 2h\n  $ wa messages 120363000000000000@g.us --from-others --json",
    fromFlagsConflict: "Use only one of --from-me and --from-others",
    kindMustBeOneOf: "--kind must be one of {kinds}",
    messagesOlder: "{messages}\n\nOlder: wa messages {chat} --cursor {cursor}",
    searchDescription: "Full-text search over stored messages",
    queryWords: "words to look for",
    chatLimitOption: "limit to one chat",
    maxResults: "max results",
    contactsDescription: "Search contacts by name or phone",
    contactQuery: "name or phone fragment",
    headerName: "name",
    headerProfile: "profile",
    headerPhone: "phone",
    headerJid: "jid",
    headerBusiness: "business",
    yes: "yes",
    no: "no",
    groupsDescription: "List the groups you belong to",
    groupQuery: "filter by group name",
    headerGroup: "group",
    headerMembers: "members",
    newDescription: "List messages received since a cursor (without waiting)",
    sinceSeqOption: "cursor from the previous call; omit to just get the current cursor",
    onlyThisChat: "only this chat",
    includeMine: "include messages you sent",
    maxMessages: "max messages",
    newHelp:
      "\nExample:\n  $ wa new                   # prints the current cursor\n  $ wa new --since-seq 120   # messages after seq 120",
    waitDescription: "Wait until a new message arrives (or the timeout passes)",
    waitSinceSeqOption: "cursor from the previous call",
    timeoutOption: "how long to wait (max 55)",
    waitHelp: "\nExample:\n  $ wa wait --chat Maria --timeout 45",
    timeoutTooLong: "--timeout cannot exceed 55 seconds",
    mediaDescription: "Work with message media",
    mediaDownloadDescription: "Download the media of a message to the local media folder",
    messageIdArg: "message id (shown as #id by `wa messages`)",
    mediaDownloadHelp: "\nExample:\n  $ wa media download Maria 3EB0A1B2C3",
    mediaSaved: "Saved {size} ({type}) to {path}",
    unknownType: "unknown type",
    checkDescription: "Check which phone numbers have a WhatsApp account",
    phoneArgs: "phone numbers with country code",
    headerWhatsapp: "whatsapp",
    checkHelp: "\nExample:\n  $ wa check +55\\ 11\\ 99999-9999 5511988887777",
  },
  send: {
    visibleNote:
      "\nThis is visible to other people and cannot be undone. It needs policy mode `send` (or `draft` + `wa draft confirm`),\nthe recipient in the allowlist, and respects rate limits. See `wa policy show`.",
    sendDescription: "Send a message (text, media, location, contact, poll)",
    kindMustBeOneOf: "--kind must be one of {kinds}",
    noStdinText: "No text received on stdin.",
    quoteMessage: "quote this message",
    chatArg: "JID, phone number or name",
    messageId: "message id",
    skipConfirmation: "skip the confirmation prompt",
    textSendDescription: "Send a text message (use - as <text> to read it from stdin)",
    textDraftDescription: "Draft a text message (use - as <text> to read it from stdin)",
    mentionOption: "JIDs to @mention",
    mediaSendDescription: "Send an image, video, audio, voice note, document or sticker from a local file",
    mediaDraftDescription: "Draft an image, video, audio, voice note, document or sticker from a local file",
    mediaKindOption: "{kinds} (default: guessed from the extension)",
    captionOption: "caption",
    fileNameOption: "file name shown to the recipient",
    locationSendDescription: "Send a map location",
    locationDraftDescription: "Draft a map location",
    placeNameOption: "place name",
    placeAddressOption: "place address",
    contactSendDescription: "Send a contact card",
    contactDraftDescription: "Draft a contact card",
    pollSendDescription: "Send a poll with 2 to 12 options",
    pollDraftDescription: "Draft a poll with 2 to 12 options",
    multipleOption: "allow choosing more than one option",
    sentDryRun: "Dry run: validated and audited, NOT sent (to {chat}).",
    sent: "Sent to {chat}. message id: {id}",
    unknownId: "unknown",
    replyDescription: "Reply to (quote) a message",
    replyMessageArg: "message to quote",
    replyTextArg: "reply text (- reads stdin)",
    exampleHelp: "{note}\n\nExample:\n  $ {command}",
    examplesHelp: "{note}\n\nExamples:\n{commands}",
    forwardDescription: "Forward a message to another chat",
    forwardChatArg: "chat that has the message",
    forwardToChatArg: "destination chat",
    editDescription: "Edit the text of a message you sent",
    yourMessageIdArg: "your message id",
    newTextArg: "new text (- reads stdin)",
    edited: "Message edited.",
    deleteDescription: "Delete a message (only for you by default; --everyone revokes it for all)",
    everyoneOption: "delete for everyone, visible to the other participants",
    deleteForEveryoneQuestion: "Delete message {id} for EVERYONE?",
    deleteForMeQuestion: "Delete message {id} for you only?",
    deletedForEveryone: "Message deleted for everyone.",
    deletedForMe: "Message deleted for you.",
    draftDescription: "Prepare messages for human confirmation instead of sending them",
    draftHelp: `
In policy mode \`draft\` this is the only way to send: create a draft, review it, then confirm it.

Examples:
  $ wa draft create text Maria "See you at 7"
  $ wa draft list
  $ wa draft confirm <draftId>
  $ wa draft discard <draftId>`,
    draftCreateDescription: "Create a draft without sending it",
    draftCreated: "Draft {id} created for {chat}. Preview: {preview}\nSend it with: wa draft confirm {id}",
    draftListDescription: "List drafts",
    draftHeaderId: "id",
    draftHeaderStatus: "status",
    draftHeaderKind: "kind",
    draftHeaderChat: "chat",
    draftHeaderExpires: "expires",
    draftHeaderPreview: "preview",
    draftConfirmDescription: "Send a pending draft",
    draftIdArg: "draft id",
    draftConfirmQuestion: "Send draft {id} now? It cannot be undone.",
    draftDiscardDescription: "Discard a pending draft",
    draftDiscarded: "Draft discarded.",
  },
} as const;
