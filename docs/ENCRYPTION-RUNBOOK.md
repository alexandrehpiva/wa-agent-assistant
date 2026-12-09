# Encryption at rest: runbook

How to encrypt the local databases and the WhatsApp session, back them up, restore them, rotate the key and recover from failures. Run these steps on the Mac that hosts the daemon, from a normal terminal.

Related documents: [SECURITY-MODEL.md](SECURITY-MODEL.md#local-files-keychain-and-encryption-at-rest) (what encryption does and does not protect), [ARCHITECTURE.md](ARCHITECTURE.md#storage), [TROUBLESHOOTING.md](TROUBLESHOOTING.md).

## Contents

- [How it works](#how-it-works)
- [Rules for every step](#rules-for-every-step)
- [Command reference](#command-reference)
- [1. Create the key and save the recovery key](#1-create-the-key-and-save-the-recovery-key)
- [2. Back up](#2-back-up)
- [3. Encrypt the databases](#3-encrypt-the-databases)
- [4. Move the WhatsApp session into the encrypted store](#4-move-the-whatsapp-session-into-the-encrypted-store)
- [5. Verify](#5-verify)
- [Restore a backup](#restore-a-backup)
- [Rotate the key](#rotate-the-key)
- [Recovery and rollback](#recovery-and-rollback)
- [Failure modes](#failure-modes)
- [Clean up plain-text copies](#clean-up-plain-text-copies)

## How it works

| Item                     | Detail                                                                                                                                                                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Format                   | SQLCipher 4 (via `better-sqlite3-multiple-ciphers`).                                                                                                                                                                                        |
| What is encrypted        | `db.sqlite` (messages, chats, audit), `agent.sqlite` (assistant state) and, optionally, the WhatsApp session (`auth/` becomes `auth.sqlite`).                                                                                               |
| Key                      | One random 32-byte master key in the macOS login Keychain (service `wa-agent-assistant.db`, account `owner`). Each file uses its own HKDF-SHA256 subkey derived from the master key and a purpose label, so two files never share a key.    |
| Recovery key             | The master key in base32 with a checksum, shown **once** by `wa db key recovery` in an interactive terminal. You store it in a password manager.                                                                                            |
| Open path                | The daemon decides by the file header: an encrypted file without a key fails closed; a plain file opens as before. `WA_DB_DRIVER=node` selects the built-in SQLite driver, which cannot open encrypted files and cannot run these commands. |
| Protects against         | A stolen disk, a copied state directory, a leaked backup.                                                                                                                                                                                   |
| Does not protect against | Another process of your macOS user, which can read the Keychain item with the same `security` tool. Turn FileVault on as well.                                                                                                              |

State files involved:

```
~/.wa-agent/
  db.sqlite  agent.sqlite        encrypted by step 3
  auth.sqlite                    created by step 4 (auth/ is then empty)
  auth.plain-pre-cripto/         the plain session folder kept by step 4 until you delete it
  db-crypto.json                 when the recovery key was confirmed, plus a public key fingerprint
  backups/
    db-<date>/                   from `wa db backup`
    pre-encrypt-<date>/          verified plain copy made by `wa db encrypt`
    pre-restore-<date>/          the files replaced by `wa db restore`
    auth-sqlite-<date>/          the encrypted session kept by `wa db auth rollback`
```

## Rules for every step

- **Stopping the daemon.** Under a LaunchAgent use `launchctl bootout` so launchd does not restart the daemon in the middle of a migration; otherwise use `wa daemon stop`. Start it again with `wa daemon start` (it loads the LaunchAgent again when one is installed) or `launchctl bootstrap`.

  ```bash
  LABEL=gui/$(id -u)/com.wa-agent-assistant.daemon
  PLIST=~/Library/LaunchAgents/com.wa-agent-assistant.daemon.plist
  launchctl bootout "$LABEL"                       # stop and unload
  launchctl bootstrap gui/$(id -u) "$PLIST"        # load and start
  launchctl kickstart -k "$LABEL"                  # plain restart with the job loaded
  ```

- While the daemon is stopped on purpose, commands that talk to it (`wa status`, `wa chats`, `wa login`) refuse with a "stopped on purpose" hint instead of starting a detached daemon. Use only `wa daemon status`, `wa doctor` and `wa db ...`.
- **Never** print, paste or log the recovery key, the database key or message content. `wa db` output carries only counts, sizes, SHA-256 digests and paths.
- **Never scan a QR code** during these steps. If a QR is requested after a migration, roll back (see [Recovery and rollback](#recovery-and-rollback)): a new QR means the session was not read.
- `sqlite3` cannot open encrypted databases. Use `wa db backup`, not `sqlite3 .backup`.

## Command reference

| Command                                                           | Daemon                    | What it does                                                                                                                                                                                         |
| ----------------------------------------------------------------- | ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wa db status`                                                    | any                       | Shows the driver, key presence and fingerprint, the state of each database, whether the recovery key is confirmed, where the session lives, FileVault, and plain-text copies (paths and sizes only). |
| `wa db key init`                                                  | any                       | Creates the master key in the Keychain (never printed). Refuses if one exists.                                                                                                                       |
| `wa db key recovery`                                              | any, interactive terminal | Shows the recovery key once and asks you to type its last group of four characters to confirm you saved it.                                                                                          |
| `wa db key restore [--force]`                                     | any, interactive terminal | Puts the key back in the Keychain from the recovery key (hidden input). `--force` replaces a different key.                                                                                          |
| `wa db backup [--dest dir] [--only name] [--require-encrypted]`   | **running or stopped**    | Consistent, verified copy (one read transaction) with a `manifest.json`.                                                                                                                             |
| `wa db restore <dir> [--only name] [--yes]`                       | stopped                   | Puts a backup folder back after checking every copy against the manifest.                                                                                                                            |
| `wa db encrypt [--dry-run] [--only name] [--skip-recovery-check]` | stopped                   | Encrypts `db.sqlite` and `agent.sqlite` from a verified backup.                                                                                                                                      |
| `wa db decrypt [--dry-run] [--only name]`                         | stopped                   | Turns the databases back into plain text.                                                                                                                                                            |
| `wa db auth encrypt [--dry-run]`                                  | stopped                   | Imports `auth/` into an encrypted `auth.sqlite`, checked byte for byte.                                                                                                                              |
| `wa db auth rollback [--dry-run]`                                 | stopped                   | Writes the current session from `auth.sqlite` back to `auth/`.                                                                                                                                       |

`--only` accepts `messages`, `agent` (and `auth` for backup and restore).

## 1. Create the key and save the recovery key

```bash
wa db status                  # Key: absent
wa db key init                # creates the key in the Keychain, prints only a fingerprint
wa db key recovery            # in YOUR terminal: shows the recovery key once
```

Store the recovery key in a password manager (for example a secure note named "wa-agent-assistant database recovery"), clear the terminal scrollback, then type the last group of four characters when asked. `wa db encrypt` and `wa db auth encrypt` refuse to run until the recovery key of the **current** key is confirmed (unless you pass `--skip-recovery-check` to `encrypt`, which is not recommended).

Without the Keychain item **and** the recovery key, encrypted data cannot be read. Treat the recovery key like the data itself.

## 2. Back up

With the daemon running:

```bash
DEST=~/.wa-agent/backups/pre-change-$(date +%Y%m%d-%H%M%S)
wa --json db backup --dest "$DEST" --require-encrypted > "$DEST.json" && echo "backup ok: $DEST"
```

- Exit code `0` means every copy was reopened and verified (`integrity_check`, schema version, tables, full-text index). Anything else: **do not continue**; read stderr.
- `--require-encrypted` fails rather than writing a plain-text copy when there is no key. Once the key exists, copies are encrypted even while the live databases are still plain text.
- Without `--json` the output is one line per database and `backup_dir=...`, for example `messages ok encrypted=yes rows=37886 bytes=7462912 sha256=... path=...`.
- The folder holds `messages.sqlite`, `agent.sqlite`, `auth.sqlite` (once the session is migrated) and `manifest.json`. Copies are never pruned automatically.

## 3. Encrypt the databases

Downtime is typically one to three minutes. Preconditions, with the daemon running:

```bash
wa db status                  # Key: present; Recovery key: confirmed
wa doctor
```

```bash
# 1. backup (section 2)
DEST=~/.wa-agent/backups/pre-encrypt-run-$(date +%Y%m%d-%H%M%S)
wa --json db backup --dest "$DEST" --require-encrypted > "$DEST.json" || exit 1

# 2. stop
launchctl bootout "$LABEL"          # or: wa daemon stop
wa daemon status                    # must say it is not running

# 3. rehearse, then migrate
wa db encrypt --dry-run             # works on temporary copies, changes nothing
wa db encrypt

# 4. start and confirm
launchctl bootstrap gui/$(id -u) "$PLIST"     # or: wa daemon start
sleep 15
wa --json status                    # state "connected", loginPending false
wa doctor                           # Database messages/agent: encrypted (SQLCipher 4)
```

What `wa db encrypt` does per database: checkpoint, integrity check and row counts; a verified plain backup in `backups/pre-encrypt-<date>/`; a converted copy made from that backup and checked again; an atomic swap; a check through the real open path, with automatic restore of the backup if that fails.

## 4. Move the WhatsApp session into the encrypted store

Do this after step 3 has run for a while without problems. Preconditions: key present, recovery key confirmed, session connected.

```bash
wa --json status               # state "connected", loginPending false
wa db status                   # WhatsApp session: plain folder auth/ (about N files)
```

```bash
# 1. back up the databases (section 2). The session folder itself is kept by the migration.
# 2. stop the daemon
# 3. rehearse and migrate
wa db auth encrypt --dry-run   # "auth would_convert files=N bytes=N digest=..."
wa db auth encrypt             # "auth converted ...", plain_folder=~/.wa-agent/auth.plain-pre-cripto

# 4. start and confirm there is NO new QR
launchctl bootstrap gui/$(id -u) "$PLIST"
for i in $(seq 1 12); do
  wa --json status | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(j.state,j.loginPending)})'
  sleep 5
done                           # expect: connected false
ls ~/.wa-agent/auth | wc -l    # 0: nothing is written to the folder any more
wa db status                   # WhatsApp session: encrypted_db
```

Every file of `auth/` goes into `auth.sqlite` with its exact name and bytes; the copy is reopened and compared file by file (SHA-256) before anything moves. Then `auth/` is renamed to `auth.plain-pre-cripto` (deleting it is your decision) and an empty `auth/` is left.

**If the state is `awaiting_login` or `logged_out`, or `loginPending` is true, do not scan the QR.** Roll back at once (see below).

## 5. Verify

- `wa db status`: key present, recovery key confirmed, each database `encrypted`, session `encrypted_db`.
- `wa doctor`: no plain-text database, FileVault state.
- Search still works (`wa search <word> -n 1`) and the message count grows when you send yourself a message from the phone.
- `tail ~/.wa-agent/launchd.err.log` shows no key or open errors.

## Restore a backup

Messages received after the backup are lost from the local store.

```bash
launchctl bootout "$LABEL"
wa db restore "$DEST" --yes      # the current files go to ~/.wa-agent/backups/pre-restore-<date>/
launchctl bootstrap gui/$(id -u) "$PLIST"
```

`wa db restore` checks every copy against `manifest.json` (SHA-256, integrity, row counts) before touching anything, swaps atomically, checks again, and puts the current files back if anything fails. Restoring an encrypted backup needs the same key in the Keychain.

## Rotate the key

There is no in-place re-key command. Rotation is a controlled decrypt followed by a fresh encrypt, so plan a short downtime and a backup first.

1. Back up (section 2) and stop the daemon.
2. `wa db decrypt` (databases back to plain text); if the session is in `auth.sqlite`, `wa db auth rollback`.
3. Remove the old Keychain item: `security delete-generic-password -s wa-agent-assistant.db -a owner`.
4. `wa db key init`, then `wa db key recovery` and save the **new** recovery key (the old one is now useless; remove it from the password manager once the new setup is verified).
5. `wa db encrypt`, and `wa db auth encrypt` if you use the encrypted session.
6. Start the daemon and verify (section 5). Delete plain-text copies you no longer need.

Old encrypted backups need the **old** key. Keep the old recovery key until those backups are deleted, or create fresh backups under the new key.

## Recovery and rollback

From most to least preferred.

**Back to plain text, keeping everything received since the migration:**

```bash
launchctl bootout "$LABEL"; wa db decrypt; launchctl bootstrap gui/$(id -u) "$PLIST"
```

**Back to the backup you made before the change:**

```bash
launchctl bootout "$LABEL"; wa db restore "$DEST" --yes; launchctl bootstrap gui/$(id -u) "$PLIST"
```

**Session problems after step 4 (a QR was requested, or the daemon cannot read `auth.sqlite`):**

```bash
launchctl bootout "$LABEL"
wa db auth rollback      # writes the CURRENT session from auth.sqlite back to auth/, checked byte for byte;
                         # the encrypted database is kept in ~/.wa-agent/backups/auth-sqlite-<date>/
launchctl bootstrap gui/$(id -u) "$PLIST"
```

If even that fails (for example the key is gone): stop the daemon, `rmdir ~/.wa-agent/auth && mv ~/.wa-agent/auth.plain-pre-cripto ~/.wa-agent/auth`, move `~/.wa-agent/auth.sqlite*` aside and start. That folder is the session as it was at migration time. WhatsApp usually accepts it; in the worst case the phone asks you to link again (message history in `db.sqlite` is not lost).

**The Keychain item is lost but you have the recovery key:** `wa db key restore`, type the key (hidden input), then start the daemon. If the Keychain already holds this key, the command says so and changes nothing, which is also a safe way to prove that your saved recovery key is correct.

**No key at all (Keychain lost and no recovery key):** the encrypted files cannot be read. Use the plain copies kept by the migrations: with the daemon stopped, copy `backups/pre-encrypt-*/messages.sqlite` over `db.sqlite` and `agent.sqlite` over `agent.sqlite`, remove the `-wal` and `-shm` files next to them, and start. This is why those copies are kept until you choose to delete them.

## Failure modes

| Symptom                                                           | Likely cause                                               | What to do                                                                          |
| ----------------------------------------------------------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `wa db encrypt` says the daemon is running                        | The daemon must be stopped                                 | `launchctl bootout "$LABEL"` or `wa daemon stop`, check with `wa daemon status`     |
| "The recovery key of the current key was not confirmed as saved"  | Step 1 not finished, or the key was replaced               | Run `wa db key recovery` again in a terminal                                        |
| "There is no database key in the Keychain"                        | `wa db key init` not run, or the Keychain item was removed | `wa db key init` (new key) or `wa db key restore` (existing key)                    |
| Keychain read error on start                                      | Login Keychain locked                                      | Unlock the Keychain (log in to the Mac session) and restart the daemon              |
| `WA_DB_DRIVER=node cannot encrypt or decrypt`                     | The built-in driver is selected                            | Unset `WA_DB_DRIVER`                                                                |
| Daemon refuses to open a database                                 | Encrypted file without the matching key                    | Restore the key (`wa db key restore`) or restore a backup                           |
| A QR appears after step 4                                         | The session was not read from `auth.sqlite`                | Do not scan; run `wa db auth rollback`                                              |
| `auth.sqlite is in use but auth/ still has files` in `daemon.log` | A leftover plain folder alongside the encrypted store      | Check `wa db status`; remove stray files only after confirming the session connects |
| `wa db restore` refuses a backup                                  | The manifest, a checksum or integrity check failed         | Use another backup; never edit a backup folder                                      |
| `wa db backup --require-encrypted` fails                          | No key yet                                                 | Run step 1 first                                                                    |
| `wa db status` lists plain-text copies                            | Old backups from before encryption                         | See the next section                                                                |

## Clean up plain-text copies

Do this only after at least a week of normal operation on the encrypted setup, and only for paths you have confirmed.

1. Turn on **FileVault** first (System Settings, Privacy & Security, FileVault) and keep its recovery key in your password manager. Without it, deleted files can survive on the SSD.
2. List the plain-text copies: `wa db status` (section "Plain-text copies": paths and sizes; nothing is opened).
3. Delete the exact paths you approved. This is irreversible, for example:

   ```bash
   rm -rf ~/.wa-agent/backups/pre-encrypt-*          # old plain copies of the databases
   rm -rf ~/.wa-agent/auth.plain-pre-cripto          # the old plain session folder
   ```

4. Prove the recovery key still works: run `wa db key restore` and type it. "The Keychain already holds this key" confirms your saved copy is correct and changes nothing.
5. `wa doctor` should then report no plain-text database, no plain-text backup and FileVault on.
