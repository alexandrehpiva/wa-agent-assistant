/** Namespace `fileSecrets`: the file-backed secret store used where there is no system keychain (Linux, WSL2). */
export default {
  storageNotice:
    "Notice: on this system secrets (authenticator seed, database key, 9router key) are kept in files protected only by permissions (mode 0600, in {dir}). They are NOT encrypted at rest, and any process running as your user can read them. Keep the state directory on the Linux disk, not under /mnt/c.",
  storage: {
    doctorName: "secret storage",
    keychain: "Secrets are kept in the macOS Keychain.",
    file: "Secrets are kept in files in {dir}, protected only by permissions (not encrypted at rest).",
    dirMissing: "The secrets directory does not exist yet (created when the first secret is saved).",
    dirOk: "The secrets directory has mode 0700.",
    dirOpen:
      "The secrets directory {dir} is more open than 0700 (mode {mode}); it is fixed on the next write.",
    filesOk: "Secret files have mode 0600.",
    fileOpen: "The secret file {name} is more open than 0600 (mode {mode}); it is fixed on the next read.",
    windowsMount:
      "The secrets directory is on a Windows drive (/mnt/c): permissions do not apply there. Move the state directory to the Linux disk.",
  },
} as const;
