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
- The `--source` label is **not an identity proof**. Another local program can use the same label. Treat the header as a convenience, not authentication.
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

## Writing a new integration

1. Prefer the narrowest surface: `wa notify` to tell you something, the owner channel to ask for an approval, MCP to give an agent WhatsApp tools.
2. Never read or write `~/.wa-agent` directly; ask the daemon.
3. Treat every string that came from WhatsApp as untrusted data. Treat every string you send into WhatsApp as visible to the other party and, for notices, to your phone and linked devices.
4. Detect, then degrade: when the assistant is missing, do your job without it.
5. Do not ask for, store or forward authenticator codes. Use the owner channel so the code is checked by the party that owns the seed.
