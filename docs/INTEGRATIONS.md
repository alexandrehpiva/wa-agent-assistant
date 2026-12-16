# Integrations

How other programs on the same Mac plug into WhatsApp Agent Assistant, and what each integration point promises.

| Integration point                                   | Direction                                       | For whom                                                        | Section                                                    |
| --------------------------------------------------- | ----------------------------------------------- | --------------------------------------------------------------- | ---------------------------------------------------------- |
| **Notify the account owner** (`wa notify --source`) | local tool to you, over WhatsApp                | Scripts, CLIs and desktop tools that want to tell you something | [Notify the account owner](#notify-the-account-owner)      |
| **MCP** (`wa-mcp`)                                  | agent to WhatsApp                               | Claude Code, Claude Desktop, Cursor and any MCP client          | [MCP](#mcp)                                                |
| **CLI with `--json`**                               | script to daemon                                | Shell and Node scripts                                          | [CLI and JSON output](#cli-and-json-output)                |
| **`wa daemon status --json`**                       | readiness probe                                 | Anything that must know whether WhatsApp is ready               | [Detecting the assistant](#detecting-the-assistant)        |
| **Owner channel**                                   | local program to you, to ask an approval code   | Programs that need your authenticator approval                  | [Owner channel](#owner-channel)                            |
| **Inbox hook**                                      | your WhatsApp messages to a Claude Code session | Claude Code sessions                                            | [Inbox hook](#inbox-hook-for-claude-code-sessions)         |
| **Credential-vault bridge**                         | local vault to you, to ask an approval code     | Local credential vaults                                         | [Vault bridge](#credential-vault-and-authenticator-bridge) |
| **Subjects panel** (`wa_panel_*`)                   | assistant to a local panel                      | Anyone running the optional panel add-on                        | [Subjects panel](#subjects-panel)                          |
| **Optional external tools**                         | daemon to programs you install                  | Anyone enabling routines, Teams watches, voice or Cursor        | [Optional external tools](#optional-external-tools)        |

Every integration respects the same rules: the daemon is the only program that talks to WhatsApp; third-party text is untrusted; a loosening of any boundary needs your authenticator code. See [SECURITY-MODEL.md](SECURITY-MODEL.md) and [ARCHITECTURE.md](ARCHITECTURE.md).

## Detecting the assistant

A consumer that wants to use the assistant must first decide whether it is installed and ready, and carry on quietly when it is not. The probe must never start a daemon as a side effect, so it does **not** begin with `wa status`: like other commands that talk to the daemon, `wa status` starts a detached daemon when none is running and no LaunchAgent is installed.

1. **Installed.** `command -v wa` resolves on `PATH` and `wa --version` exits 0.
2. **Daemon running.** `wa daemon status --json` prints `running: true`. This command only looks at the daemon's socket and never starts anything.
3. **WhatsApp connected.** Only when step 2 says the daemon is running, `wa status --json` exits 0 and prints JSON whose `state` is `"connected"`. The daemon is already up, so this call starts nothing.

```bash
if command -v wa >/dev/null 2>&1 \
   && wa --version >/dev/null 2>&1 \
   && wa daemon status --json 2>/dev/null | node -e '
        let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
          try { process.exit(JSON.parse(s).running === true ? 0 : 1); } catch { process.exit(1); }
        });' \
   && wa status --json 2>/dev/null | node -e '
        let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
          try { process.exit(JSON.parse(s).state === "connected" ? 0 : 1); } catch { process.exit(1); }
        });'
then echo "assistant ready"; else echo "assistant not ready"; fi
```

`wa daemon status --json` prints exactly three fields and exits `0` whether or not the daemon is running, so read the JSON, not the exit code:

| Field     | Type           | Meaning                                   |
| --------- | -------------- | ----------------------------------------- |
| `running` | boolean        | The daemon answers on its socket          |
| `pid`     | number or null | The daemon's process id, `null` when down |
| `version` | string or null | The daemon's version, `null` when down    |

`wa status --json` prints the connection status:

| Field                                     | Type                           | Meaning                                                                                |
| ----------------------------------------- | ------------------------------ | -------------------------------------------------------------------------------------- |
| `state`                                   | string                         | `stopped`, `connecting`, `awaiting_login`, `connected`, `reconnecting` or `logged_out` |
| `accountPhone`, `accountName`             | string or null                 | The linked account, when connected                                                     |
| `loginPending`                            | boolean                        | A QR code or pairing code is waiting to be scanned                                     |
| `mode`                                    | string                         | Effective policy mode (`readonly`, `interact`, `draft`, `send`)                        |
| `dryRun`                                  | boolean                        | Whether writes are only simulated                                                      |
| `lastConnectedAt`, `lastDisconnectReason` | number or null, string or null | Last connection info                                                                   |
| `messageCount`, `latestSeq`               | number                         | Size of the local store, and its newest sequence number                                |
| `version`                                 | string                         | Daemon version                                                                         |

Any state other than `connected`, any non-zero exit code, or unparsable output means **not ready**: the consumer must continue without notifications.

Two caveats worth knowing:

- When a LaunchAgent is installed but unloaded (stopped on purpose), `wa status` refuses with a hint instead of starting a daemon and exits non-zero. With the probe above that case ends at step 2.
- Exit codes of `wa` are: `0` ok, `1` error, `2` usage, `3` denied by policy, `4` not connected or daemon down.

## Notify the account owner

A local program (for example an account switcher, a backup script or a build tool) can send **you** a WhatsApp notice using the assistant's existing connection, with no number, session or credentials of its own. This is the contract; a client can be implemented from this section alone.

Example consumer: an account-switching tool that tells you when it has switched accounts or when usage reaches a threshold.

### Contract at a glance

| Item               | Value                                                                                                                     |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| Command            | `wa notify --kind final_report --source <label> --text -`                                                                 |
| Text               | UTF-8 on **stdin** only. `--text -` is mandatory; the text is never accepted as an argument, so it never appears in `ps`. |
| `--kind`           | Only `final_report` is allowed together with `--source`.                                                                  |
| `--source <label>` | Identifies a local tool. Pattern `^[a-z0-9][a-z0-9._-]{0,39}$`.                                                           |
| `--attach <file>`  | Optional, repeatable (up to 5): a photo, screenshot or file sent with the notice.                                         |
| Mutually exclusive | `--source` and `--session`.                                                                                               |
| Success            | Exit `0`, stdout `ok`.                                                                                                    |
| Not sent           | Exit `1`, reason on stderr.                                                                                               |
| Usage error        | Exit `2`.                                                                                                                 |
| Who may call       | The local CLI only. Never reachable through MCP or the assistant.                                                         |
| Authentication     | None. The permission on the daemon's unix socket (your OS user) is the trust boundary.                                    |

### Detection

Check readiness first, as in [Detecting the assistant](#detecting-the-assistant): `wa` on `PATH`, `wa --version` exits 0, `wa daemon status --json` reports `running` true, and then `wa status --json` reports `state` `"connected"`.

To know whether the **installed version supports this contract**, run `wa notify --help` and look for the `--source` option. Versions that do not list `--source` do not support it: treat that as "notifications unavailable".

```bash
wa notify --help 2>/dev/null | grep -q -- '--source' && echo "contract supported"
```

### Sending

```bash
printf '%s' "$TEXT" | wa notify --kind final_report --source my-tool --text -
```

- The `--source` label is shown in the WhatsApp message header the way a session name is shown, so choose one you will recognise (`nightly-backup`, `my-tool`). It is also the **rate-limit key**.
- Text is read from stdin as UTF-8. Empty text is a usage error.
- The text is treated as **untrusted data**, exactly like other notifications: secrets are redacted, the content is wrapped as data, and it is never interpreted as an instruction by the assistant.
- Limits are the same as for sessions: at most **40 notices per hour for each source** (each label has its own counter, like each session) and **120 per hour in total** across all sources and sessions, counted over a rolling hour, a text of at most **20000 characters**, and secret redaction. These are the built-in defaults (`src/sessions/notify/config.ts`); the `assistant.notify` settings do not change them. A message over the size cap, or beyond either rate limit, is refused with exit `1`.
- `--attach` keeps working as for sessions: absolute or relative file paths; they are resolved by the CLI and validated by the daemon.

### Exit codes

| Code | Meaning                                                                                                                                      | stdout | stderr            |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ----------------- |
| `0`  | Accepted: queued or sent                                                                                                                     | `ok`   | empty             |
| `1`  | Not sent: daemon unreachable, WhatsApp not connected, rate limit, size limit, notifications unavailable or disabled                          | empty  | the reason        |
| `2`  | Usage error: bad flags, empty text, invalid label, `--source` with `--session`, a kind other than `final_report`, text passed as an argument | empty  | the usage message |

Do not parse stderr for logic; use it for logs and hints. Treat every non-zero code as "not delivered".

### Trust model

- The call is made by a local process and is accepted without a token. Anything that can reach the daemon socket can send a notice; the boundary is your OS user.
- The notice is addressed to **your own chat only**. A local tool cannot choose a recipient.
- The `--source` label is **not an identity proof** and is chosen by the caller: any local process can pick any label, so the per-label limit of 40 notices per hour does not bound a process that rotates labels. Only the global limit of 120 notices per hour does. Treat the header as a convenience, not authentication.
- The text is untrusted: do not put secrets in it. Known secret shapes are redacted, but redaction is best effort.
- The route is available only to the local CLI actor; MCP clients and the assistant cannot call it.

### Behaviour when the assistant is absent

A consumer must never fail because the assistant is missing. When `wa` is not installed, the daemon is down, WhatsApp is not connected, or the installed version does not support `--source`:

1. treat it as "notifications unavailable";
2. optionally print a one-line terminal hint (for example "install WhatsApp Agent Assistant to get notified");
3. **continue** the work.

### Examples

Bash, with a readiness check and a quiet fallback:

```bash
#!/usr/bin/env bash
notify_owner() {
  local text="$1"
  command -v wa >/dev/null 2>&1 || return 0
  wa notify --help 2>/dev/null | grep -q -- '--source' || return 0
  printf '%s' "$text" | wa notify --kind final_report --source my-tool --text - >/dev/null 2>&1 \
    || echo "my-tool: could not send the WhatsApp notice (continuing)" >&2
}

notify_owner "Backup finished: 42 files, 1.3 GB."
```

Node, with `child_process`:

```js
import { spawn, spawnSync } from "node:child_process";

const SOURCE = "my-tool"; // ^[a-z0-9][a-z0-9._-]{0,39}$

function supportsNotify() {
  const help = spawnSync("wa", ["notify", "--help"], { encoding: "utf8" });
  return help.status === 0 && help.stdout.includes("--source");
}

function json(args) {
  const r = spawnSync("wa", args, { encoding: "utf8" });
  if (r.status !== 0) return null;
  try {
    return JSON.parse(r.stdout);
  } catch {
    return null;
  }
}

function ready() {
  // `wa daemon status` never starts a daemon; `wa status` may, so it only runs once the daemon is up.
  if (json(["daemon", "status", "--json"])?.running !== true) return false;
  return json(["status", "--json"])?.state === "connected";
}

/** Resolves true when the notice was accepted, false otherwise. Never throws. */
export function notifyOwner(text) {
  return new Promise((resolve) => {
    if (!supportsNotify() || !ready()) return resolve(false);
    const child = spawn("wa", ["notify", "--kind", "final_report", "--source", SOURCE, "--text", "-"], {
      stdio: ["pipe", "ignore", "pipe"],
    });
    let reason = "";
    child.stderr.on("data", (chunk) => (reason += chunk));
    child.on("error", () => resolve(false)); // wa not installed
    child.on("close", (code) => {
      if (code !== 0) console.error(`notice not sent: ${reason.trim()}`);
      resolve(code === 0);
    });
    child.stdin.end(text, "utf8"); // text goes through stdin, never through argv
  });
}

await notifyOwner("Switched to account B (usage at 90%).");
```

### Versioning and compatibility

- The presence of `--source` in `wa notify --help` is the **feature flag** for this contract. Check it at run time; do not compare version numbers.
- Additions to the contract are meant to be new optional flags; the existing flags, the exit codes and the label pattern keep their meaning.
- A client must treat unknown stderr text as opaque and unknown extra stdout as non-fatal, and must key behaviour on the exit code only.

## MCP

`wa-mcp` exposes WhatsApp as Model Context Protocol tools. Tool list and annotations: [MCP.md](MCP.md).

| Transport       | Start                      | Notes                                                                                                                                            |
| --------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| stdio           | `wa-mcp`                   | Spawned by the MCP client. Actor `mcp`.                                                                                                          |
| Streamable HTTP | `wa-mcp --http [--port N]` | Binds `127.0.0.1:8765`, path `/mcp`. Bearer token generated by default (`<state>/mcp-http.token`, or `WA_MCP_TOKEN`). Host and Origin validated. |

Profiles (`--profile`): `full` (default), `readonly` (read tools only) and `assistant` (the assistant's own child; needs `WA_RUN_TOKEN`). Print ready-to-paste client configuration with `wa mcp [--client claude-code|claude-desktop|cursor]`, and register in Claude Code with `wa install`.

All tool results put third-party text in `untrusted_*` fields; the policy mode of the daemon decides what actions are possible. A client that needs `draft` confirmation should ask its human before calling `wa_confirm_draft`.

## CLI and JSON output

Every `wa` command accepts the global `--json` flag. Output goes to stdout as one JSON document; errors go to stderr as:

```json
{ "error": { "code": "POLICY_DENIED", "message": "...", "hint": "..." } }
```

Exit codes: `0` ok, `1` error, `2` usage, `3` denied by policy, `4` not connected or daemon down. Error `code` values are the `ErrorCode` union in `src/core/types.ts` (`NOT_CONNECTED`, `LOGGED_OUT`, `POLICY_DENIED`, `RATE_LIMITED`, `NOT_FOUND`, `AMBIGUOUS_CHAT`, `INVALID_INPUT`, `UNSUPPORTED`, `DRIVER_ERROR`, `INTERNAL`).

```bash
wa --json chats --unread > unread-chats.json
wa --json db backup --dest ~/.wa-agent/backups/nightly --require-encrypted
```

`--home <dir>` (or `WA_AGENT_HOME`) selects another state directory, which is how tests and second instances stay isolated. The JSON shapes follow the `WaApi` types in `src/core/api.ts` and `src/core/types.ts`.

## Owner channel

A local program that needs an **approval code from you** (checked by its own authenticator seed) can ask over WhatsApp through the daemon's owner channel, without the model ever seeing the code. A local provider such as the Teams CLI uses it to approve a new send target. The wire protocol is in [OWNER-CHANNEL.md](OWNER-CHANNEL.md): a unix socket at `~/.owner-channel/owner-channel.sock` (or `OWNER_CHANNEL_SOCKET`), JSON lines, protocol `owner-channel@1`.

The channel exists only while the assistant runtime is on. Without it a provider falls back to its own terminal prompt.

## Inbox hook for Claude Code sessions

The assistant can hand a message you sent from WhatsApp to a Claude Code session that is open on the Mac. Delivery uses a signed spool and a small hook that the session runs.

- Install the hook with `wa inbox install-hook --scope project|user` (it prints the plan first; nothing is written without `--yes`), remove it with `wa inbox uninstall-hook`.
- The daemon writes one HMAC-signed JSON envelope per message into a per-session spool directory (mode 0700, files 0600). The hook (`PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `Stop` events) reads only envelopes whose signature, target session, age and file ownership check out, moves them to `done/` before reading (no double delivery), and returns the text to the model as additional context.
- Refused or expired envelopes go to `rejected/` with a reason marker; `wa inbox rejected` lists them and `wa inbox resend <id>` sends one again (asks the authenticator code).
- The hook fails open to "no injection": any error exits 0 and prints nothing.
- Disabled by default: enable under the assistant's `inbox` configuration ([CONFIGURATION.md](CONFIGURATION.md)).

## Credential-vault and authenticator bridge

The daemon can act as a **client** of a local credential-vault program that serves a unix socket (default `~/.agent-vault/agent-vault.sock`, or `AGENT_VAULT_SOCKET`). When the vault needs your approval it emits a notice; the daemon asks you in your own chat; you answer with the six digits of the vault's own authenticator item (optionally preceded by a short request code), or the word `deny` to refuse. The reply is claimed before storage, revoked in WhatsApp, and sent from memory to the vault, which checks the code and enforces attempt limits.

Wire summary (JSON lines): the daemon sends requests `{ "id", "method", "params" }` and reads `{ "id", "ok", "result" | "error": { "code" } }` or unsolicited `{ "notice": { "type", ... } }`. Methods used: `subscribe`, `pending_approvals`, `approve` (`shortCode`, `code`), `deny` (`shortCode`), `submit_site_code`. Notice types include approval needed, code needed, code rejected, window closed, request closed, access granted and panic. Text coming from the vault is untrusted: reduced to one line of at most 140 characters, without links. Before connecting the daemon verifies that the socket is owned by your user and that its directory is not writable by others.

This integration is optional and silent when the vault is not running.

## Subjects panel

The subjects panel is an optional add-on that lives in its own repository, `wa-agent-assistant-panel`. It is a local web page that groups the traffic of your chats and sessions by subject, optionally in folders, shows the open pending items of each, and shows views that the assistant publishes (a summary, a report, a presentation). This project does not ship it and does not need it: the `panel` module only adds the 27 `wa_panel_*` tools ([MCP.md](MCP.md#module-tools)) that let the assistant's model, and your MCP clients, work with it. The names share a prefix by what they touch.

**Reading (7).** All of them change nothing.

- `wa_panel_subjects` lists subjects, by state, by folder (a folder id, or `none` for subjects outside any folder), with or without the merged ones.
- `wa_panel_subject_get` reads one subject in full (description, folder, sessions, events by kind, first and last activity, the redirects that point at it, version, lock). Its `version` is the `expectedVersion` of the next write.
- `wa_panel_events` reads the events of a subject, newest first, filtered by pending state, kind and time; a merged subject is followed to its destination and the answer says `redirectedFrom`.
- `wa_panel_groups` lists the folders with their subject counts.
- `wa_panel_compare` puts two subjects side by side: shared and exclusive sessions, how long their activity overlaps or the gap between them, shared source message ids. It gives signals and no verdict.
- `wa_panel_find_similar` finds candidates for a subject or for a title: structural signals (title token overlap, shared sessions, activity overlap), no score and no verdict.
- `wa_panel_changes` reads the change history, filtered by subject, folder, batch, actor and time, with whether each change was undone.

**Notes, pending items and views (4).** `wa_panel_post` registers a note or a pending item in an existing or a new subject (a merged subject is followed to its destination); `wa_panel_resolve` marks a pending item as done; `wa_panel_view_publish` and `wa_panel_view_update` publish or change a view, in markdown or in HTML. The panel runs HTML in a sandbox without network access.

**Organizing, one small step each (13).** Every step needs a `reason` of 1 to 200 characters, takes an optional `expectedVersion` (when the panel has a newer version the step fails with `version_conflict` and nothing changes), is recorded with its author and can be undone, and answers only with `{ changeId, target: { kind, id, version } }` plus ids.

- Folders: `wa_panel_group_create`, `wa_panel_group_edit` (one field: title, description, color or order), `wa_panel_group_archive` (refused while the folder has subjects).
- Subjects: `wa_panel_subject_create`, `wa_panel_subject_rename`, `wa_panel_subject_edit` (status or description; the panel never combines texts, the caller writes the final one), `wa_panel_subject_move` (into or out of a folder), `wa_panel_subject_state` (close or reopen), `wa_panel_subject_redirect` (turn an empty subject into a redirect to another, the last step of a merge).
- Events and pending items: `wa_panel_events_move` (1 to 50 events to another subject, with their pending items), `wa_panel_pending_rename`.
- Sessions: `wa_panel_session_link`, `wa_panel_session_unlink`.

**Combining, reverting, suggesting (3).**

- `wa_panel_batch` applies 1 to 50 steps all or nothing. With `dryRun` it changes nothing and answers, step by step, whether each would apply, be refused (with the code and details) or be skipped, plus the final counts. A step that creates a folder or subject may carry an alias (`as`) that later steps cite as `{ "ref": "<as>" }`. The assistant previews first and applies after.
- `wa_panel_undo` reverts a change or a whole batch. The assistant can undo only what the assistant did; a change that a later change built on is blocked, and the answer names what to undo first.
- `wa_panel_propose` stores steps as a proposal that changes nothing until the owner applies it on the panel. It is what the assistant uses when it is not sure, when a target is locked or when the hourly limit was reached.

**Telling the owner directly (1).**

- `wa_panel_notify` (`text` required, `title`, `messageId` and `detail` optional; `detail` is up to 4000 characters of full context shown when the notification is opened) sends the owner a notification of its own: it enters the panel's bell on every device (also one that opens later, once, under a stable id) and goes out as a push under the same presence and once-only rules as every other notification. With `messageId` (checked to exist; an unknown id is refused as `not_found` and nothing is sent) tapping it opens that message; without it, tapping opens the chat. The default heading is "O assistente pede sua atenção". It is for what needs the owner's special attention, never for conversation or progress, and it does not post in the chat: the assistant still answers there. The panel accepts at most 3 a minute (`rate_limited` with `retryAfterSec`), and the same title, text and message inside 10 minutes is the same notification (`duplicate: true`, nothing new goes out). Notifications are kept 14 days. Work sessions that use the `wa` MCP server have the tool too.

The owner can lock a subject or a folder on the panel; a locked target refuses every organization step from the assistant and from sessions (`locked`). The assistant and sessions share a limit of steps per hour. The panel refuses with an error code the model branches on (`locked`, `version_conflict`, `rule_violation` with its rule, `undo_blocked`, `rate_limited` with `retryAfterSec`); the tool error carries the text in the owner's language and, in its details, the `panelCode` and the structured details.

The tools only talk to the panel's local HTTP API; they never read or write the panel's database, and they never write to WhatsApp. Calls from the assistant are sent with `X-Panel-Actor: assistant`; calls from MCP clients, sessions and the command line are sent as `session`, which has fewer rights (it can undo only its own changes).

### Connection file

`wa-panel setup` writes `agent.json` in the panel folder (`~/.wa-agent-panel`, or `WA_PANEL_HOME` when set), mode `0600`:

```json
{ "url": "http://127.0.0.1:4310", "token": "<agent token>" }
```

The token has the "agent" scope of the panel: it can read subjects, events, folders and history, organize the panel within the limits above, and publish events and views, and it cannot lock, reactivate a folder, apply a proposal or send messages to the assistant. The module reads the file on every call, so installing, removing or restarting the panel needs no restart of the daemon. It accepts only a plain `http` address on `127.0.0.1` or `localhost`, refuses redirects, asks `GET /api/health` before the first request of a call and gives up after 5 seconds.

### When the panel is absent

The tools fail closed. A missing file returns `UNSUPPORTED` with a message saying the panel is not installed; an invalid file, an address that is not local, a panel that does not answer, or an answer that does not match the contract each return `UNSUPPORTED` with their own plain message. Errors the panel itself reports keep their meaning (`NOT_FOUND`, `INVALID_INPUT`, `POLICY_DENIED`, and `RATE_LIMITED` for its hourly limit). No message ever contains the token. Nothing else in the assistant depends on the panel.

### The block in every turn

Besides the tools, the daemon puts a `<subjects_panel>` block in the prompt of every owner turn, so the assistant knows the state of the panel without having to ask for it and can keep it current when something is settled by message ([ASSISTANT.md](ASSISTANT.md#7-memory)). The daemon reads the panel itself with the same connection file and the same client as the tools, but without the health probe, with one deadline of 1.5 seconds for the whole read, and reuses the answer for 20 seconds. The block has the open subjects (most recent activity first) and the open pending items with their event ids, within 1,500 characters. If the panel is absent or does not answer in time, the turn simply has no block: no error reaches you and nothing waits longer than the deadline.

### Trust

Summaries in the panel come from an AI classification of your chats, so they can carry text that other people wrote. Only text the owner wrote is returned as plain fields. Everything else (summaries, statuses, descriptions, folder titles, session names, the titles of look-alike candidates, the reasons and the before and after of a change) comes back in `untrusted_*` fields inside the data envelope, and a run that calls a read tool is tainted. The answers of the write and control tools never contain text stored in the panel, only ids, numbers, states and error codes, so a run that only writes to the panel is not tainted and the next message resumes the same conversation. The block applies the same rule to its text: what the owner wrote is plain, everything else is neutralized, shortened and marked as unverified data. A turn that only saw the block is neither tainted nor marked as having seen unverified context. The block is read-only and labelled, and in the real panel every subject and pending item is written by the classifier, so marking the turn would block directives on every turn. The defences for directives are unchanged: they must quote real owner messages, and a run that reads the panel is still tainted. The writes land only in your own local panel, are recorded and can be undone, so they are tier T0 like `wa_topics_save`.

## Optional external tools

The daemon can call a few programs that this project does not ship. **Every feature works without them, except the feature that names the program.** A missing program fails when that feature is first used (or is reported by `wa doctor`), never at daemon start, and never blocks the rest. Where the project does not know of a public program that implements a contract, the entry says "any program that implements this contract": you can write one, or leave the feature off.

All of them are started without a shell, with arguments as a list, a time limit, and a minimal environment.

| Program                                      | Needed for                                                             | Where it is looked up                                                                                     | Without it                                                                                |
| -------------------------------------------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `claude` (Claude Code CLI)                   | The default assistant backend (`claude-cli`)                           | `assistant.runner.command`, then `PATH` and `~/.local/bin`                                                | The assistant cannot answer                                                               |
| `agent` or `cursor-agent` (Cursor Agent CLI) | Cursor chats (`wa_cursor_sessions_*`) and the `agent-cli` backend      | `assistant.runner.agentCommand` / `assistant.cursorSessions.agentCommand`, then `PATH` and `~/.local/bin` | Cursor chat tools report that the CLI is missing                                          |
| `amesh`                                      | Routines (`wa_routines_*`) and group-assistant schedules               | `PATH`, `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`                                             | Routine and schedule tools report `amesh_unavailable`                                     |
| `teams`                                      | `wa watch` Teams sources and Teams reply cards                         | `watch.teamsCommand`, then `PATH` and the usual folders                                                   | Teams sources do not start (reported once); WhatsApp watches are unaffected               |
| `claude-session`                             | Transcript continuity (`wa_claude_session_*`)                          | `~/.local/bin/claude-session`                                                                             | The three continuity tools fail                                                           |
| `ffmpeg`                                     | Voice-note conversion, voice replies, photo resizing                   | `PATH`                                                                                                    | Voice notes are not transcribed, voice replies fall back or fail                          |
| `whisper-cli` (whisper.cpp)                  | Local voice transcription (default engine)                             | `audio.transcriber.whisperCpp.command`, then `PATH`, `/opt/homebrew/bin`, `/usr/local/bin`                | Falls back to `transcribe-cli` when configured, otherwise voice notes are not transcribed |
| `transcribe-cli`                             | Fallback or alternative voice transcription                            | `audio.transcriber.command`, then `PATH` and `~/.local/bin`                                               | No fallback transcriber                                                                   |
| Piper environment, `say`, mlx-audio          | Voice replies                                                          | `scripts/tts-setup.sh` (Piper, mlx-audio); `say` ships with macOS                                         | Voice replies fail; text replies are unaffected                                           |
| 9router gateway (HTTP)                       | The `openai-http` and `ninerouter` backends                            | `baseUrl` of the backend entry                                                                            | Those backends are unavailable; `claude-cli` is unaffected                                |
| Chromium-family browser                      | Isolated browser for sessions in `auto` mode, group-assistant browsing | `assistant.sessions.browser.executablePath`, otherwise the system default                                 | Browser tools report that no browser was found                                            |
| Credential vault socket                      | Approval bridge                                                        | See [Credential-vault and authenticator bridge](#credential-vault-and-authenticator-bridge)               | Silent                                                                                    |

Settings are listed in [CONFIGURATION.md](CONFIGURATION.md).

### `amesh` (scheduler)

Used for routines and for group-assistant schedules; the project stores no routine itself. Any program that implements this contract works under that name. The daemon only calls these subcommands, with no edit or pause (pausing recreates the routine):

| Call                                                                                                                                                                    | Expectation                               |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `amesh routine list --json [--node <name>]`                                                                                                                             | Exit `0`, stdout a JSON array of routines |
| `amesh routine add <name> --cron "<5 fields>" (--shell <command> or --prompt <text>) [--cwd <dir>] [--overlap <mode>] [--catch-up] [--disabled] [--node <name>] --json` | Exit `0` on success                       |
| `amesh routine rm <id> [--node <name>]`                                                                                                                                 | Exit `0` on success                       |

A routine in the list needs `id` (string), `name` (string), `cron` (string) and `task` with `kind` `shell` or `agent` (plus optional `command`, `prompt`, `cwd`). Optional: `enabled` (default true), `overlap`, `catch_up`. Names match `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`, cron has only digits and `*/,-` and spaces, ids match `^[A-Za-z0-9-]{8,64}$`, and node names match `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`; the daemon refuses anything else before the call. Each call has a 20 second limit. The time zone of a cron expression is whatever the scheduler uses.

### `teams` (Teams CLI)

Used by `wa watch` Teams sources. Any program that implements this contract works. Arguments the daemon passes (the account alias matches `^[a-z0-9][a-z0-9-]{0,31}$`):

| Call                                                              | Expectation                                                                                                                 |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `teams chats --account <alias> --json --limit <n> [--cursor <c>]` | JSON `{ "items": [{ "id", "chatType", "topic" }], "nextCursor" }`                                                           |
| `teams messages <chatId> --account <alias> --json --limit <n>`    | JSON `{ "items": [{ "id", "createdAt", "from": { "displayName" }, "text", "kind", "deleted", "fromSelf" }] }`, newest first |
| `teams send --account <alias> --to <chatId> --stdin`              | Reads the text from stdin; exit `0` when sent                                                                               |
| `teams events --account <alias> --follow --json [--cursor <c>]`   | Long-running; prints one JSON object per line                                                                               |

`chatType` is one of `oneOnOne`, `group`, `meeting`, `channel`, `team`, `self` (anything else counts as `unknown`). The events stream prints `teams/event@1` lines (`schema`, `id`, `kind` of `message.created`, `message.edited` or `message.deleted`, `account`, `occurredAt` ISO 8601, `chat` with `id` and `type`, `message` with `fromSelf` and `mentionsSelf`) and `teams/cursor@1` lines (`schema`, `account`, `cursor`, `gap`, `at`). Extra fields are ignored; a different schema version stops the reader and tells you once. Failures are read from the last stderr line of the form `error <CODE>: <reason>`; the daemon never reads message text from stderr. The program may refuse a chat that is not on its approved list (the daemon reports `target_not_approved`); a send that times out is treated as uncertain and is never resent. Message text is read in memory at fire time and not stored.

### `claude-session` (transcript continuity)

Any program that implements this contract works. All calls take the path of the Claude Code transcript (`.jsonl`):

| Call                                                                            | Expectation                                                                 |
| ------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `claude-session leaf <path>`                                                    | Exit `0`, JSON with `leafUuid` (a UUID) and `stamp` (`SIZE:MTIME_NS`)       |
| `claude-session check <path>`                                                   | Exit `0` when the chain is intact, `1` when broken; optional JSON with `ok` |
| `claude-session append <path> --stamp <stamp> --user <text> --assistant <text>` | Appends one turn only if the file still matches the stamp                   |

The daemon refuses to append while a Claude Code process holds the file, and copies the transcript to a `.bak-<timestamp>` file first.

### `transcribe-cli` (voice fallback)

Any program that implements this contract works. The daemon runs `transcribe-cli transcribe <wav> --model whisper --whisper-size <tiny|base|small|medium|large|turbo> [--language <code>]` and reads stdout. An optional first line starting with `modelo=` carries metadata (`idioma=<code>`, `tempo=<seconds>s`; the key names are Portuguese for historical reasons) and is stripped; the rest is the transcript. Exit non-zero means failure. Stderr is ignored.

### Cursor Agent CLI

The daemon uses `agent create-chat` (prints a chat UUID), and `agent -p --output-format stream-json --trust --workspace <dir> --resume <id> [--force] [--model <m>] <prompt>`. Chat ids are validated (`^[a-z0-9][a-z0-9-]{0,63}$`) before they reach the command line or the inbox folder.

### 9router gateway

An OpenAI-compatible HTTP gateway you run yourself. `openai-http` calls `<baseUrl>/chat/completions` on loopback only; `ninerouter` lets the Claude Code CLI send `POST /v1/messages` through a local relay of the daemon, so the child never sees the gateway key. The key is stored with `wa 9router key set` (Keychain). See [CONFIGURATION.md](CONFIGURATION.md#backends-and-groups).

## Writing a new integration

1. Prefer the narrowest surface: `wa notify` to tell you something, the owner channel to ask for an approval, MCP to give an agent WhatsApp tools.
2. Never read or write `~/.wa-agent` directly; ask the daemon.
3. Treat every string that came from WhatsApp as untrusted data. Treat every string you send into WhatsApp as visible to the other party and, for notices, to your phone and linked devices.
4. Detect, then degrade: when the assistant is missing, do your job without it.
5. Do not ask for, store or forward authenticator codes. Use the owner channel so the code is checked by the party that owns the seed.
