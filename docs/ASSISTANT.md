# The assistant layer

An optional layer, **off by default**, that lets the account owner talk to an AI through WhatsApp. You message your own chat ("Message yourself"); the daemon runs a restricted, headless Claude on your request and answers in the same chat. Anything risky waits for your approval.

This guide is for the person who runs the daemon. It covers what the assistant does, how to enable it, and one section per capability, with the configuration keys and their defaults. Every default below was checked against `src/policy/assistant-config-schema.ts`; the complete key list is in [CONFIGURATION.md](CONFIGURATION.md).

Related: [SECURITY-MODEL.md](SECURITY-MODEL.md) (tiers, human gate, isolation), [ARCHITECTURE.md](ARCHITECTURE.md) (layers and flow), [MCP.md](MCP.md) (tools and profiles), [INTEGRATIONS.md](INTEGRATIONS.md) (local tools that notify you), [OWNER-CHANNEL.md](OWNER-CHANNEL.md) (code requests from other local programs).

**Contents**

1. [What it is](#1-what-it-is) · 2. [Install and enable](#2-install-and-enable) · 3. [Configuration](#3-configuration) · 4. [Talking to it](#4-talking-to-it) · 5. [Approvals](#5-approvals) · 6. [The authenticator code](#6-the-authenticator-code-human-gate) · 7. [Memory](#7-memory) · 8. [Voice notes](#8-voice-notes) · 9. [Voice replies](#9-voice-replies) · 10. [Claude Code sessions](#10-claude-code-sessions) · 11. [Notifications from sessions and local tools](#11-notifications-from-sessions-and-local-tools) · 12. [Cursor Agent, transcripts and the editor](#12-cursor-agent-transcript-continuity-and-the-editor) · 13. [Routines](#13-routines) · 14. [Watches](#14-watches) · 15. [Group assistant](#15-group-assistant) · 16. [Backends and usage](#16-backends-and-usage) · 17. [Operations](#17-operations) · 18. [Uninstall](#18-uninstall) · 19. [Security posture](#19-security-posture-and-residual-risks)

## 1. What it is

When enabled, the daemon watches **your own chat**. A message you write there becomes a request: the daemon runs one headless `claude -p` turn with a restricted tool profile and sends the answer back to the same chat. Out of the box it can:

- Answer questions using this project's WhatsApp tools in read mode (chats, messages, contacts, groups, search).
- Keep notes and standing rules for you and use them later ([memory](#7-memory)).
- Understand voice notes, transcribed locally ([voice](#8-voice-notes)), and answer by voice on request.
- Search, read and delegate work to your Claude Code sessions ([sessions](#10-claude-code-sessions)).
- Ask you for approval before anything visible to other people or that changes state ([approvals](#5-approvals)).

What it is not:

- It does not read other people's chats and reply on its own. Only messages **you** send to **your own chat** are requests. A message from anyone else, a forwarded message, a duplicate, an old message or an echo of the assistant's own reply never triggers a run. (The [group assistant](#15-group-assistant) is a separate, explicitly configured feature.)
- It is not a second policy. Whatever it tries to send to a third party still goes through the policy engine (`policy.mode`, allowlist, limits) **and** needs your approval.
- It does not use the WhatsApp Business Platform. The ban risk in the [README](../README.md#limitations-and-ban-risk) applies to every message it sends.

**Language.** The assistant answers in the language you write. The fixed notices and cards the daemon itself writes (approval cards, delivery notes, error sentences) are in English, and the commands and approval words below are English only. The voice features are the exception: the shipped text-to-speech voices and text normalization are Brazilian Portuguese, and transcription defaults to Portuguese (see the language keys in sections 8 and 9).

**Privacy.** The assistant runs `claude`, so the text of your requests and whatever the model reads to answer them goes to Anthropic through your Claude Code login. Voice notes are transcribed locally.

## 2. Install and enable

Requirements: macOS (the installer uses launchd and the Keychain), Node.js 24 or newer, a logged-in `claude` CLI (`claude auth login`), and optionally `ffmpeg` and `whisper-cpp` for voice notes. On other systems the daemon, CLI and MCP server work, but the installer does not apply and `policy.humanGate` defaults to `off`.

```bash
wa login                      # link the phone (see the README)
wa install --dry-run          # print the plan, change nothing
wa install                    # LaunchAgent + MCP registration; the assistant stays OFF
wa doctor                     # verify
wa totp setup                 # enroll your authenticator app (once)
wa agent enable               # approve with your authenticator code
```

`wa install` (options: `--with-assistant`, `--no-mcp`, `--label <label>`, `--dry-run`) does the following, and is idempotent:

1. Checks prerequisites: Node 24+, the build output, and `claude` (version and login; a missing `claude` is only a warning unless you pass `--with-assistant`).
2. Creates the state directory (0700), `config.json` (0600, with `"assistant": { "enabled": false }` if the file did not exist) and the assistant workspace `<state>/assistant/workspace` (0700). It never deletes or reorders keys you already have.
3. Writes `~/Library/LaunchAgents/com.wa-agent-assistant.daemon.plist` (starts at login, restarts on failure, logs `launchd.out.log` and `launchd.err.log` in the state directory) and loads it.
4. Registers the MCP server `wa` in Claude Code at **user scope** with the `full` profile. This makes the WhatsApp tools available in every Claude Code session on the machine (your policy still applies). Use `--no-mcp` to skip it and register where you need it (`wa mcp --client claude-code` prints the command).

`wa install status` shows the LaunchAgent, daemon, MCP registration and assistant state. After you rebuild (`pnpm build`), restart the daemon with `wa daemon restart`.

### Enabling

Enabling is an escalation, so it needs your authenticator code, not a WhatsApp message from the assistant. `wa agent enable` asks for it in the terminal; the daemon can also ask in your own chat. It approves **only** the `enabled` flip: if anything else in `config.json` differs from the last approved configuration, the command is refused with `POLICY_DENIED` and rolls the flag back. Apply other changes first ([Configuration](#3-configuration)), then enable. `wa agent disable` turns it off without any code (stricter changes are free).

Then test from the phone: open your own chat and write `/status`, then ask something simple ("what time is it?").

## 3. Configuration

The `assistant` key lives in `<state>/config.json` next to `policy`. There is no `wa assistant set`: edit the file, then reload (`kill -HUP <pid>` with the pid from `wa daemon status`) or run `wa daemon restart`. `wa agent config` prints the effective configuration. Rules:

- Unknown keys, wrong types and out-of-range values are errors that name the key; a bad file keeps the previous configuration.
- A change that makes things **stricter** applies silently. A change that makes things **looser** (a higher limit, enabling Bash, a longer validity, a bigger allowlist, a new sessions root, ...) needs your authenticator code and shows a diff. If you deny it, the daemon keeps the previously approved configuration (kept in `<state>/config.approved.json`).
- Three keys exist but are not implemented and reject any non-default value: `assistant.approvals.allowRunScope`, `assistant.tiers.overrides`, `assistant.sessions.mcpAccess`.

The main settings (full list: [CONFIGURATION.md](CONFIGURATION.md)):

| Key                                                           | Default                              | Meaning                                                                                                                                       |
| ------------------------------------------------------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `assistant.enabled`                                           | `false`                              | Master switch.                                                                                                                                |
| `assistant.replyPrefix`                                       | `""`                                 | Optional signature on every reply (max 32 characters). Messages that start with it are never requests.                                        |
| `assistant.timezone`                                          | `null`                               | IANA zone for every time shown to you; `null` = the computer's.                                                                               |
| `assistant.lateMessages`                                      | `act`                                | What to do with your own messages that arrived while the daemon was offline: `act` runs one recovery turn; `ask` lists them and opens a card. |
| `assistant.trigger.maxRequestAgeSec`                          | `300`                                | Older messages are ignored (`stale`).                                                                                                         |
| `assistant.trigger.acceptKinds`                               | text, voice, audio, image, document  | Message kinds that can be requests.                                                                                                           |
| `assistant.trigger.maxQueue`                                  | `5`                                  | Requests waiting while one runs.                                                                                                              |
| `assistant.trigger.bareImageWaitMs`                           | `30000`                              | A photo without caption waits this long for your next message so both go in one turn; `0` = no wait.                                          |
| `assistant.runner.model` / `effort`                           | `"sonnet"` / `"medium"`              | Model alias and effort passed to `claude`.                                                                                                    |
| `assistant.runner.maxTurns`                                   | `250`                                | Turn ceiling of one run (a loop brake, not a usage limit).                                                                                    |
| `assistant.runner.maxBudgetUsdPerRun`                         | `null`                               | Per-run cost cap; `null` = none. A number tightens, removing it loosens.                                                                      |
| `assistant.runner.wallClockSec` / `idleSec`                   | `600` / `120`                        | A run is killed after this long, or after this long with no output.                                                                           |
| `assistant.runner.allowBash`                                  | `false`                              | Turning it on is an escalation.                                                                                                               |
| `assistant.limits.*`                                          | 20 runs/h, USD 5/day, 12 replies/min | See [limits](#limits-and-cost).                                                                                                               |
| `assistant.approvals.ttlSec`                                  | `3600`                               | How long an approval request stays valid.                                                                                                     |
| `assistant.session.rotateAfterTurns` / `rotateAfterIdleHours` | `40` / `12`                          | The model conversation restarts after this many turns or this idle time.                                                                      |

Example, a tighter assistant that answers in English and caps each run at one dollar:

```json
{
  "assistant": {
    "enabled": true,
    "timezone": "Europe/London",
    "runner": { "maxBudgetUsdPerRun": 1 },
    "audio": { "language": "en" }
  }
}
```

## 4. Talking to it

Plain messages in your own chat are requests. A message that starts with `/` followed by one of the words below is a **command**, handled by the daemon itself **without running the model**. Commands cannot be injected by a model or a forwarded message, and they work while the assistant is paused.

| Command                                         | What it does                                                                                                                       |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `/status`                                       | State (idle, working, paused with the reason), queue length, pending approvals, runs in the last hour, spend in the last 24 hours. |
| `/pause [reason]`                               | Stop answering and cancel the current request. Stays paused until you resume with your code.                                       |
| `/resume`                                       | Asks for your authenticator code; if accepted, the assistant resumes.                                                              |
| `/cancel`                                       | Stop the current request and drop the queued ones.                                                                                 |
| `/retry`                                        | Run the last interrupted or failed request once more.                                                                              |
| `/usage`                                        | Usage per backend in the queue, without running the model.                                                                         |
| `/new`                                          | Start a fresh model conversation on the next request. Saved notes stay.                                                            |
| `/help`                                         | List the commands.                                                                                                                 |
| `/yes CODE`, `/no CODE`                         | Answer an approval request.                                                                                                        |
| `/watches`, `/watch pause\|resume\|delete NAME` | List, pause, resume or delete [watches](#14-watches).                                                                              |

Unknown `/words` (a file path, for instance) are treated as normal requests. A message the assistant did not accept is recorded with a reason (`not_from_me`, `not_self_chat`, `own_reply`, `daemon_sent`, `signature_prefix`, `forwarded`, `duplicate`, `stale`, `paused`, `disabled`, `unsupported_kind`, `too_large`, `empty`, `command_handled`, `lone_code`, `rate_limited`); see `wa agent runs`.

How requests behave:

- Messages that arrive while a run is working are combined into **one** turn that runs after it. A forwarded message is kept as untrusted context for 10 minutes (at most 5 messages) for your next request; it is never itself a request.
- Photos go to the model as images it can see. Replying to a message gives the turn the quoted message (and what it quotes, up to 6 hops), each marked with who wrote it.
- A run that stops midway (time limit, no activity, process ended, `claude` error) is retried once automatically in a fresh conversation, told what already ran so it does not repeat it. A restart of the daemon in the middle of a run tells you to send `/retry`.
- While it works, your chat shows "typing..." (`assistant.reply.typingIndicator`, default `true`).
- Replies are split into parts of at most `assistant.reply.maxPartChars` (3000) and `maxParts` (6).
- Late messages: `wa agent catch-up [--since HH:MM]` runs the recovery turn over messages that were never processed.
- Human pacing: `assistant.humanVoice.enabled` (default `false`) adds a random delay, a minimum gap, a composing indicator and a no-repeat window to the assistant's messages.

## 5. Approvals

Every tool the assistant wants to call is classified into a tier (table in [SECURITY-MODEL.md](SECURITY-MODEL.md)):

- **T0**: allowed without asking (reads, status, memory reads, session reads).
- **T1**: allowed without asking only in a safe context: replying to your own chat or writing a note, when the run has **not** touched third-party content.
- **T2**: asks you first (anything visible to other people, changes to chats, sending to a session, shell, file edits).
- **T3**: never available to the assistant (login, logout, aliases, group creation and administration, deleting messages, confirming drafts, policy and configuration).

When a T2 call is needed, the daemon sends a message in your own chat built from the **real** tool input (never from the model's description), for example:

```text
May I send the text "Running 10 minutes late" to "Alex Example" (5511****0000)? You can answer right here.
```

- Reply `yes K7F2` or `/yes K7F2` to allow, `no K7F2` or `/no K7F2` to deny (`y`, `n` and `deny` also work, with or without the slash), with a 4 to 8 character code (`assistant.approvals.codeLength`). Nothing may follow the code.
- A short code is shown only when two or more requests are waiting; then a swipe-reply to the card with `1` (allow) or `2` (deny), a thumbs-up if `assistant.approvals.reactionApprove` is on, or an answer in your own words (read by a tool-less model that only says which card and yes or no; the daemon applies it with the same locks) also work.
- The summary shows the **resolved** recipient (canonical JID, masked, plus the contact name as untrusted data) and the exact text as a JSON string, so line breaks cannot forge a fake "yes" line. If the secret redactor hid something, the message says so.
- What you approve is exactly what runs: chat and recipient are pinned into the input. Codes are single use, bound to the run and expire after `assistant.approvals.ttlSec`. A reply older than the request, forwarded, or an echo never counts. Five wrong codes in 10 minutes pause the assistant. At most 3 requests can be pending per run and 6 requests are made per hour.
- You can also decide on the Mac: `wa agent approvals` lists recent requests, `wa agent approve <id>` / `wa agent deny <id>` decides.
- A request from a run that read third-party content, or above `assistant.approvals.plainReplyMaxTier`, needs your reply quoting the card. Requests revive if you answer late (`reviveWindowHours`, default 24, with a "are you sure?" step).

Approval is **not** enough to send to a third party: `policy.mode` must be `send`, the recipient must be in `policy.allowedRecipients`, and the rate limits apply. With the default policy an approved send is still denied with `POLICY_DENIED`, and the assistant tells you which setting would have to change.

### Group sends: one card per message

With `policy.allowGroups` on, every message or change in a group, whoever asks (the assistant, a Claude Code session over MCP or the `wa` CLI), waits for your answer to a card (`policy.groupSendConfirmation`, default `always`):

```text
I will post in the group "Project Team" (8 participants, id ending 482913):

"Thanks, Bea! This looks great."
Mentioning: +5511988887777 (name you saved: "Bea")

Requested by: the assistant.
May I send it? 1 yes, 2 no, or write the adjustment.
```

The card always shows the number of participants and the end of the group id, warns when another chat has the same name, shows people by number first (then where the name comes from), and for media sends you the file itself above the card with its size and a hash prefix. `1` sends exactly that text once; `2` sends nothing; any other answer is an adjustment (nothing is sent and a new card follows). A bare `1`/`2` counts only when the card is the only thing waiting and the last message the daemon sent you; otherwise reply quoting the card. No unlock or earlier approval skips the card; an unanswered card expires after 15 minutes. With the assistant off there is no card, so groups stay denied. `groupSendConfirmation: "off"` returns to the allowlist rule and needs your code.

## 6. The authenticator code (human gate)

Loosening anything (policy, assistant configuration, enabling the assistant, aliases, logout, draft confirmation by agents, memory revert, bypass grants, ...) needs a code from your authenticator app. This is the **human gate**; the assistant can never satisfy it and a plain "yes" never does.

```bash
wa totp setup      # shows a QR once; the seed is stored only in the macOS Keychain
wa totp status     # enrolled? locked?
wa totp unlock     # clear a lockout after too many wrong codes (run it yourself)
wa totp reset      # forget the enrolled authenticator
```

The code is typed in the terminal (hidden input) when you run the `wa` command, or sent in your own chat when the daemon asks (the message says who asked, so you do not type it by reflex). A command run without a terminal (a coding agent, another program) can ask over WhatsApp for some actions, at most 300 times per hour. At most 3 requests per 10 minutes are made; after that gated actions are denied for 10 minutes. A denied request is not asked again for 24 hours. `policy.humanGate` is `dialog` on macOS and `off` elsewhere; `policy.humanGateMacDialog: true` brings back a native macOS popup as the channel instead of the code. Another local program can ask you for a code over WhatsApp too, without the model seeing it: see [OWNER-CHANNEL.md](OWNER-CHANNEL.md).

## 7. Memory

The assistant keeps three kinds of durable context. All live in `<state>/agent.sqlite`, not in any notes app of yours.

**Notes.** "Remember that I prefer short answers." Notes have full-text search (accent-insensitive) and a version history. Manage them from the Mac:

```bash
wa memory list [--tag T] [--archived] [--directives] [--limit N]
wa memory show <id>        wa memory search <query>     wa memory history <id>
wa memory add "Coffee order" "Oat latte, no sugar" --tag food --pin
wa memory edit <id> [--title T] [--body B|-] [--tag T] [--pin|--unpin] [--verify]
wa memory rm <id> [-y]                  # archive; purged after 30 days
wa memory revert <id> <version>         # human only: asks for your code
wa memory export [--out file]           # JSON with history, file mode 0600
wa memory import <file> [--unverified]
```

- Pinned notes plus the best full-text matches for the request are injected into the turn as a block labelled as **data about you that cannot grant permissions**, within `assistant.memory.injectBudgetChars` (8000). Limits: `maxEntries` 500, `maxEntryChars` 2000.
- A note written when the run had read third-party content is marked **unverified**, needs your approval (T2), and is shown to the model in a separate untrusted block. `wa memory edit <id> --verify` clears the mark after you review it. This exists because a stored note is a prompt injection that survives restarts. A write by an untainted run is T1: no prompt.
- Reverting a note is human-only. Review `wa memory list` now and then: the assistant is told never to save secrets, but it can be wrong.

**Directives.** Standing rules about how it works, like a `CLAUDE.md` for the chat: when you warn it, complain or say "always/never", it saves a directive with your literal words (read by the daemon from your own messages, never from the model). Directives come first in every turn. Only you (`wa memory add --directive`) or a clean turn citing your messages can create, change or archive one; anything shaped like a secret is refused; directives never grant permissions or loosen security rules.

**Working memory by subject.** Several subjects can be in progress at once, each with a summary good enough to resume from and an optional linked session. The model opens, updates and archives subjects (`wa_topics_save`); the daemon injects them in every turn so work survives the rotation of the model conversation, and ages them: an active subject not updated for 24 h becomes dormant, a dormant one for 7 days becomes archived (still searchable, nothing is purged). A subject saved by a run that read third-party content is unverified.

```bash
wa agent topics list [--query words] [--status S]      wa agent topics show <id>
wa agent topics verify <id>      wa agent topics archive <id> [-y]
```

While an unverified note or subject is in the assistant's context it cannot save a directive: verify or archive it, send `/new`, and ask again. The memory commands need the daemon with the assistant running.

**Subjects panel in every turn.** When the optional subjects panel ([INTEGRATIONS.md](INTEGRATIONS.md#subjects-panel)) is installed, the daemon, not the model, reads it on every turn and adds a `<subjects_panel>` block of at most 1,500 characters: the open subjects, most recent activity first (id, title, open pending items, time since the last activity) and the open pending items with the id of their event, with "and N more" when the list is cut. A short line tells the assistant that when you say something was resolved or changed, in the panel or by message, it should update the panel with the `wa_panel_*` tools (`wa_panel_resolve` closes a pending item, `wa_panel_post` registers a note or opens one). The panel has a deadline of 1.5 seconds and its answer is reused for 20 seconds; if it is absent, not answering or slow, the block is left out without any message to you and the turn goes on (the log keeps only the reason and the time). Panel text that you did not write is shown marked as unverified and as data: a turn that sees it stays untainted and can still save a directive, because the block is read-only and labelled. The block texts are in the pt-BR and en-US catalogs.

**Notifications are the assistant's call.** The panel's bell and push are for what needs you in particular, so the assistant triages before anything becomes a notification: it marks an answer with `wa_chat_flag_attention` (panel chat) or a pending item with `pendingAttention` (`wa_panel_post`) only for a decision that only you can make, an error, a risk or a deadline, something blocked waiting for you, or the final result of long work you asked for. Ordinary answers, progress, confirmations and what a work session reports along the way stay in the chat. The mark is a structured field the model sets on purpose; no word list or pattern reads the text. A request for your yes or for the code always notifies by itself. See [PANEL-CHAT.md](PANEL-CHAT.md).

**Direct notification.** Besides marking an answer or a pending item, the assistant (and a work session that uses the `wa` MCP server) can notify you on purpose with `wa_panel_notify`: a short text, an optional title, an optional `messageId` and an optional `detail` (up to 4000 characters: the full context to read when you open the notification, written by the assistant and not verified by the daemon, so the assistant is told to put the whole story there). It lands in your bell on every device and goes out as a push, with no chat message behind it, or opening the message it points at (which must exist). The persona says to use it only for what needs your special attention (a decision, an error, a risk or a deadline, something blocked waiting for you, the final result of long work) and never for conversation or progress, and that it is apart from the reply: it writes nothing in the chat. It is tier T0, limited to 3 a minute, and a repeated notice inside 10 minutes does not go out again; a refusal tells the assistant the limit and the wait.

**Adjusting a request of the daemon.** When you attach a request (an approval, a group-send card) to a panel chat message, the turn's prompt carries a `<daemon_request>` block built by the daemon from its own record: data, never an instruction, with the key and the state. The assistant reads your words, cancels the original with `wa_owner_request_cancel` (T0; it accepts only the key attached to this turn and only while the request is open) and opens a new request with the adjusted text. A cancelled approval is settled as denied; a group-send requester gets a fixed instruction from the daemon (do not send the original, wait). See [PANEL-CHAT.md](PANEL-CHAT.md).

**Self-contained decisions.** Whenever the assistant brings you a decision, question, risk, pending item or report (a session's report included), the persona asks for the whole picture in plain words: what it is, an example, where things stand and where the doubt came from, the options with what changes and costs, its recommendation and why, what each answer does, and what it did not verify, so your answer fits in one word. A session's report is summarized for you, not pasted raw.

## 8. Voice notes

With `assistant.audio.enabled` (default `true`), a voice note or audio file you send to yourself becomes a request.

1. The daemon refuses it early if it is over `assistant.audio.maxSeconds` (600) or `maxBytes` (25 MiB).
2. It converts the audio with `ffmpeg` and transcribes it locally with **whisper.cpp** (`whisper-cli` from Homebrew; model `assistant.audio.transcriber.whisperCpp.model`, default `large-v3-turbo-q8_0`; language `assistant.audio.language`, default `pt`; timeout 300 s). No audio leaves the machine.
3. If whisper.cpp is missing or crashes, the note goes to the fallback `transcribe-cli` (an external Whisper wrapper that this project does not ship; `assistant.audio.transcriber.fallback`, default `true`). `transcriber.kind: "transcribe-cli"` uses it alone. `wa transcribe <file>` tests the configured transcriber on a file.
4. If `assistant.audio.correction.enabled` (default `true`), a separate tool-less run on a fast model (`correction.model`, default `claude-haiku-5-5`, 20 s limit) reads only the raw transcript, your verified notes and your own recent messages, and fixes misheard names and terms. No word list is involved; on any failure the raw transcript is used.
5. With `assistant.audio.echoTranscript` (default `true`) you first get the corrected reading back so a mis-hearing is visible before it acts. Then the request runs like a typed one.

`assistant.audio.vocabulary.enabled` (default `true`) gives Whisper a short initial prompt built from names and terms you use (kept with a use count, forgotten after 180 days unused, secret-free). `assistant.audio.tempo` (1 to 2, default 1) speeds the audio up before transcription; it is off because it saves little and can drop phrases.

Install once, from official sources:

```bash
brew install whisper-cpp
mkdir -p ~/.local/share/wa-agent/models
curl -fL -o ~/.local/share/wa-agent/models/ggml-large-v3-turbo-q8_0.bin \
  https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q8_0.bin
```

`whisper-cli` is found on `PATH`, in `/opt/homebrew/bin` or `/usr/local/bin`, or via `whisperCpp.command`; a custom `command` or `modelDir` is a loosening. `wa doctor` reports `ffmpeg`, the transcriber, the model and the fallback state.

**A voice note is never lost.** If a transcription dies (daemon restart, out of memory), the daemon retries notes from the last 48 hours that have no transcript (at start and every 15 minutes, up to 3 times each). Nothing is transcribed while the daemon waits for an authenticator code.

**Finding and deleting a message you sent yourself.** When you say "that file" or "the message I just sent" without an id, the assistant looks first: `wa_list_owner_messages` lists what you sent in your own chat (newest first, with kind, time and file name; a file or APK is a document), and it asks only when more than one candidate fits, showing them. To delete one it calls `wa_delete_owner_message`, only when you asked in your own words in that turn; you approve a card that names the message, and it is removed on your side only. It never touches another chat, someone else's message or one the assistant sent, and `wa_delete_message` stays unavailable to it (see the [security model](SECURITY-MODEL.md)).

**Reading any message.** The assistant can read any stored message by id (`wa_read_message`): text, a voice note as its transcript, a photo (it sees it), a document as text (PDF needs `pdftotext` from `poppler`; Word, RTF, ODT and HTML use macOS `textutil`), a video as caption, one frame and the speech of its audio. Spreadsheets, presentations and archives are not read. Reading anything that is not your own typed or spoken text counts as reading third-party content (the turn is tainted).

## 9. Voice replies

Quote a message in your own chat (an answer, a note, a transcribed voice note) and ask for it as audio in any words ("read that to me"). The assistant calls `wa_speak`; the daemon reads the text from its own database (never from the model), joins the parts of a split answer and sends you a voice note that quotes the message. Asking for "an answer in audio" without a quote makes the assistant write the answer for listening.

- Long texts become notes of at most `assistant.tts.maxPartSeconds` (300 s), sent as each is ready; limits `maxChars` 20000 and `maxTotalSeconds` 1800. Text passes the secret redactor and is normalized for Brazilian Portuguese before speaking.
- Engine: **Piper** (ONNX on CPU, offline) with the Brazilian voice `assistant.tts.piper.model` (default `pt_BR-faber-medium`); optional `engine: "mlx-audio"`; fallback macOS `say` (`assistant.tts.fallback`, default `true`).
- The note is OGG/Opus mono 48 kHz at 32 kbit/s, registered in the outbound ledger so its echo is never taken as a request. `wa_speak` is tier T1: the destination is always your own chat.
- Disable with `assistant.tts.enabled: false`. The shipped voices and text normalization are Brazilian Portuguese only.

```bash
scripts/tts-setup.sh                      # Piper: venv, hash-locked dependencies, voice checked by sha256
scripts/tts-setup.sh --voice all          # every tested pt_BR voice
scripts/tts-setup.sh --engine mlx-audio   # the optional engine
wa doctor                                 # item "Text-to-speech"
wa speak --text "Voice test." --dry-run   # generate the OGG without sending
```

`wa speak` options: `--text <text>` or `--message-id <id>`, `--voice`, `--speed`, `--no-whole-reply`, `--dry-run`.

## 10. Claude Code sessions

### Reading

Ask from the phone: "what did my billing-refactor session conclude about retries?" The assistant uses `wa_sessions_list`, `wa_sessions_search`, `wa_sessions_read` (T0). The CLI has the same view:

```bash
wa sessions list [--project <dir>] [--query <text>] [--limit N]
wa sessions search <query> [--project <dir>] [--limit N]
wa sessions show <id> [--from-turn N] [--max-chars N] [--tool-results]
wa sessions open <name>        # claude --resume in the session's folder (also for sessions the assistant created)
```

It reads Claude Code's own transcripts with a tolerant parser, user and assistant text only unless you ask for tool results, redacted for secrets and wrapped as **untrusted data**. The assistant's own sessions are never listed. `assistant.sessions.roots` (absolute paths) limits which projects are visible; the default is **empty, meaning every project of the Claude config directory**, so set it to the few folders you want exposed. `assistant.sessions.denyPatterns` (default `**/.ssh/**`, `**/secrets/**`) always wins. Reading a session marks the run as tainted. The transcript format is internal to Claude Code and can change between versions.

### Delegating

"Tell my docs session to summarize the open TODOs." The tools `wa_sessions_send_message` and `wa_sessions_create` are T2 (they ask first), and the CLI has the same:

```bash
wa sessions send <id> <text|-> [--fork] [--delegated auto|readonly|approve-each]
wa sessions new <projectDir> <prompt|-> [--name N] [--delegated MODE] [--allow-same-name]
wa sessions delegation <id>   wa sessions continue <id>   wa sessions cancel <id>
```

- The delegated run is a separate headless `claude` with **no WhatsApp tools**, confined to the session's folder, always marked tainted.
- `assistant.sessions.delegatedMode` is both the default and the **ceiling**: `readonly` (Read, Glob, Grep only), `approve-each` (asks you on WhatsApp for every write or command) or `auto` (default: automatic permission mode with the usual tools; bypass only through an unlock). The assistant does not choose the mode; only your CLI can ask for a lower one.
- A run stops after `assistant.sessions.maxTurnsPerRun` turns (default 250); `stuckNoticeMin` (20) warns you about a quiet run without killing it. If the target session looks open on your computer, `assistant.sessions.whenLive` (`warn` by default, `force`, `refuse`) decides what happens; resuming never forks silently. Use `--fork` to run on a copy.
- `wa sessions new` and `wa_sessions_create` need `assistant.sessions.roots` to be set and the directory to be inside a root. Jobs that belong to no project (a search, a download, a routine) are created without a directory and run in `assistant.sessions.workDir` (default `<state>/work-sessions`, created 0700 with the inbox hook). Sessions the assistant creates are ordinary sessions: they show in the catalog and can be removed by asking (`wa_sessions_delete`, T2, only sessions it created, reversible because the transcript stays).

### Handing a message to a session (inbox and doorbell)

By default, when you ask the assistant to talk to a session, it leaves **your own words** in that session's **inbox**, a signed spool read by a hook. This needs the hook installed and the feature on:

```bash
wa inbox install-hook [--scope user|project] [--dry-run] [--yes]
# then in config.json: "assistant": { "inbox": { "enabled": true } }
```

- The session sees your message exactly as written, then labelled context blocks (written by the assistant, or attached by the daemon, such as the last notice that session sent you). When your message quotes earlier messages, the daemon attaches their full text first, in the same block and before the last notice, read from its own records (no model): the same for a WhatsApp reply and for a quote in the panel chat (one or several messages, plus what they quote in turn), each marked with its author and as data when it is not yours, with secrets redacted. The assistant's confirmation says when the quoted message went along; it does not guess that a short answer means yes. When your message quotes a report that came from a session, that session is where the reply goes: the daemon takes it from the quoted message (the origin it recorded when it sent the report, or the one session whose id is written in the quoted assistant text), ahead of your last target and of the assistant's own pick, unless you name another session in your own words. If the quote points to several sessions, or to one that is not available, nothing is sent and the assistant asks you; when a note is redirected to the quoted session, the confirmation says so. A session that answers uses `wa notify` (section 11).
- **Doorbell.** For an open session the daemon rings Claude Code's own messaging between sessions with a fixed line (the content never travels there), so the session opens a turn and the hook delivers the note. `assistant.inbox.wakeSessions` (default `true`). Sessions in bypass mode may need `"crossSessionInbound": "accept"` in `~/.claude/settings.json` to be woken; that lets any process of your OS user start a turn in any of your sessions, so it is your decision. `wa doctor` shows the channel and the setting.
- **Closed sessions.** `wa inbox open add <session...>` (needs your code) lists sessions the daemon may open in VS Code to read a note (`assistant.inbox.openSessions`; `openFallbackResume` resumes without a window if it fails).
- **From the panel chat.** Text you type in the signed-in panel chat counts as your words, like your own WhatsApp chat, but only for a turn made entirely of typed text (an attached file or photo does not change that): no recording, pending item or quote of a tainted answer (those turns refuse with `not_owner_chat`). Earlier panel messages can be relayed by id after the daemon checks them in the chat's own store. See [PANEL-CHAT.md](PANEL-CHAT.md).
- **Validity and resend.** Notes expire after `assistant.inbox.messageTtlHours` (default 24, at most 72). Expired or refused notes are announced once in your chat and can be resent after your code (`wa inbox rejected`, `wa inbox resend <id>`). `assistant.inbox.readCheckMinutes` (default 10) warns you once if a session has not picked a note up.
- If you say "that was the wrong session", the assistant moves the note (`wa_sessions_inbox_move`) before the first session reads it. You can give sessions nicknames in any words. `assistant.inbox.maintenanceSession` names a session that receives your complaints about the assistant as improvement requests.
- **Which session gets a request.** A request about a client, a project or any subject of your work goes to the session of that subject, even when it needs a recipient or group allowed (`wa policy allow`), the authenticator code or a send through WhatsApp: that session runs `wa policy allow` itself and the code still reaches you in your chat. Only what concerns the assistant itself, the daemon, the Claude accounts (`cca`) or the subjects panel goes to the maintenance session. If no session matches the subject, the assistant asks you which one.
- You can ask for a skill or slash command to be run in a session ("run /code-review in the billing session"); the note is labelled as a command request, and the session runs skills through its Skill tool and says so when a built-in command cannot run non-interactively.

### Bypass for a session (unlock)

By default, delegated sessions in `auto` mode ask permission questions as a normal session. To let one run without them, say it in your own words ("unlock the billing session for 3 hours"). The assistant calls `wa_unlock_request`, the daemon asks for your authenticator code naming the session and the expiry, and only the code grants it. A chat grant has no default duration: the assistant sizes it to the job or asks you. `assistant.unlock.maxExpiryMinutes` (default 720; `null` = no ceiling) is a guard: a longer duration is refused, never cut. "Revoke the bypass on session X" needs no code. Terminal equivalents: `wa unlock grant|list|revoke`.

### Browser for sessions

Sessions in `auto` mode can open pages, take screenshots and save images through an isolated, headless Playwright MCP browser (in-memory profile, no logins, private and local addresses blocked, never in `readonly`/`approve-each` or the assistant's own conversation). It uses your default Chromium-based browser (Brave, Chrome, Edge, Vivaldi, Opera, Arc, Chromium) or `assistant.sessions.browser.executablePath`; `enabled` defaults to `true`. It starts `@playwright/mcp` through `npx` on first use, so it needs network. Output in `<state>/browser/out` is kept 7 days and at most 200 MB.

## 11. Notifications from sessions and local tools

A Claude Code session, or any local program, can send you a WhatsApp notice through the assistant without any WhatsApp credentials of its own. The destination is always your own chat.

```bash
# from a delegated session (token from the environment)
printf '%s' "Build finished: 3 warnings." | wa notify --kind final_report --text -
# from an ordinary session of yours
printf '%s' "Which option do you prefer?" | wa notify --kind question --session <session-id> --text -
# with files (repeat --attach, up to 5)
printf '%s' "Report attached." | wa notify --kind final_report --session <session-id> --attach ./report.pdf --text -
# from a local tool that is not a Claude Code session
printf '%s' "Switched to account 2." | wa notify --kind final_report --source my-tool --text -
# a login link with a one-time token, shown unredacted and deleted after 120 s (see "Temporary secret link" below)
printf '%s' "Panel ready: https://my-mac.tailnet-name.ts.net:10000/auth?once=<token>" | wa notify --kind secret_link --session <session-id> --ttl 120 --text -
```

- `--kind` is `question` (you can answer from WhatsApp) or `final_report`. Text is read from stdin (`--text -`), never from an argument, so it does not appear in `ps`; it is treated as untrusted data with the same redaction and wrapping as other notices.
- `--source <label>` identifies a local tool that is not a Claude Code session (`^[a-z0-9][a-z0-9._-]{0,39}$`). It is shown in the message header the way a session name is and is the rate-limit key. Only `final_report` is allowed with `--source`, and `--source` and `--session` are mutually exclusive. Exit codes: `0` accepted, `1` not sent (daemon unreachable, WhatsApp not connected, rate limit; the reason is on stderr), `2` usage error. How a tool detects that the assistant is ready, and the full contract, are in [INTEGRATIONS.md](INTEGRATIONS.md).
- Attachments are checked (regular file, not a link, within `policy.maxMediaBytes`, not inside credential folders or the state directory except `outbox`), copied to the outbox, sent after the text and deleted; the audit keeps only kind and size.
- Settings: `assistant.notify.enabled` (default `true`), `wake` (`relay_and_assistant` wakes an assistant run to relay the report, `relay` only forwards), `maxWakesPerHour` (10), `maxDepth` (2), `wakeFallbackSec` (120), `questionTtlHours` (24), and the `secretLink` section below.

### Temporary secret link (`--kind secret_link`)

Every notice is redacted, and a login link whose token is a long random value (`https://<host>:10000/auth?once=<token>`) looks exactly like a secret, so it reached you cut off (`[redacted:...]`) and could not be opened. `--kind secret_link` is the one narrow exception: the link goes out **unredacted** and the daemon **deletes the message for everyone** after a short time.

```bash
printf '%s' "Panel ready: https://my-mac.tailnet-name.ts.net:10000/auth?once=<token>" \
  | wa notify --kind secret_link --session <session-id> --ttl 120 --text -
```

- Only `--session <id>` of an ordinary session (the same channel as `question` and `final_report`). No `--source`, no `--attach`, no text as an argument. `--ttl` is in seconds: default 120, at most 600.
- Every gate must pass, otherwise the **whole message is refused** with a clear reason on stderr (exit `1`, nothing sent; it never falls back to a redacted send nor to an unredacted one): the text holds one to three `http(s)` links, every link host is on `assistant.notify.secretLink.allowedHosts` (default `*.ts.net`, `127.0.0.1`, `localhost`, `100.64.0.0/10`), no link carries a user or password, and the whole text is at most 300 characters. The text around the links still goes through the normal redaction; if something there was masked, the command says how many spans.
- The message goes to your own chat only, with no link preview (the engine would otherwise open the link, and spend a one-time token). After the ttl the daemon deletes it for everyone. The schedule is saved (message id, chat and expiry time only), so it survives a daemon restart; a failed deletion is retried for about 50 minutes, then the audit log gets a `secret_link_delete_failed` line with `final=true` and you get an ordinary message asking you to delete it by hand.
- The text is **never written anywhere**: not in `db.sqlite` (the echo of the message is dropped before any write), not in the audit log, not in the notice history that feeds the context of your next reply (a fixed placeholder is stored instead), not in logs. The audit keeps session, link hosts, ttl and whether the deletion is scheduled or done.
- Settings (`assistant.notify.secretLink`): `enabled` (`true`), `allowedHosts`, `defaultTtlSec` (120), `maxTtlSec` (600, at most 3600), `maxChars` (300), `perSessionPerHour` (10), `globalPerHour` (30). Adding a host, or raising any limit, needs your authenticator code like any loosening of the configuration.
- Threat and limits: see [SECURITY-MODEL.md](SECURITY-MODEL.md#temporary-secret-link) and [ADR 0003](adr/0003-temporary-secret-link.md).
- Reports relayed to your chat carry up to 3500 characters, then a visible cut marker.

### Requests that wait for you also reach the panel

Your own WhatsApp chat is a chat with yourself, so a request there (an approval, a group-send card, a code request, a session question and the other cards) does not notify you. When the panel is installed the daemon mirrors every one that expires to the panel as an urgent request, with its deadline, and closes it when it is answered, expires or is cancelled. See [PANEL-CHAT.md](PANEL-CHAT.md#urgent-requests). The panel only shows; you still answer on WhatsApp, and the authenticator code still goes only where it did.

## 12. Cursor Agent, transcript continuity and the editor

Three smaller capabilities for people who also use Cursor or VS Code:

- **Cursor Agent chats** (`assistant.cursorSessions`, `enabled` default `true`): list and start Cursor Agent chats, leave notes in a Cursor inbox consumed on the next headless launch, and use the Cursor desktop bridge to wake an open chat when the bridge is available (`wa_cursor_sessions_*`, `wa_cursor_bridge_*`). Needs the `agent` CLI (`agentCommand`, default resolved at start). `defaultForce` (default `true`) launches with edit and shell allowed, so turn it off if you do not want that. `maxConcurrent` is 3.
- **Transcript continuity** (`wa_claude_session_leaf`, `wa_claude_session_check`, `wa_claude_session_append`): inspect a Claude Code transcript and append one turn with the external `claude-session` CLI, only when no process holds the file and after a backup.
- **Editor control** (`wa_editor_quit_vscode`): quit Visual Studio Code after your authenticator code so a transcript is free to write.

## 13. Routines

"List my routines" is free. Asking to create, pause, resume or delete one uses `wa_routines_list` (T0) and `wa_routines_create`, `wa_routines_set_enabled`, `wa_routines_delete` (T2, only in your own turn). Routines are stored by an external scheduler (the `amesh` CLI, see [Optional external tools](INTEGRATIONS.md#optional-external-tools); searched in `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin` and `PATH`); this project stores none. The create card shows exactly what will run, when (cron) and on which machine. Routines created this way get the name prefix `wa-`; the assistant can pause or delete any routine, but only after a card that shows its exact name, what it runs and its cron, and says so when it did not create it. When a routine would fire more often than every 15 minutes the card says the frequency in words. The scheduler has no pause, so pausing recreates the routine with the same content (new id). **Time zone:** this project does not set one. The cron expression is evaluated in the time zone the external scheduler uses, so check the scheduler's own setting if a routine fires at an unexpected hour.

## 14. Watches

A watch keeps an eye on chosen chats (people or groups) and writes **only to you**, in your own chat. It never sends, reacts or marks anything as read for the watched people; there is no such action.

- **Triggers** (decided by the daemon, no model): `inbound_quiet` (default: a message opens a burst; after the chat is quiet for the silence time, default 3 min, and you had the reply time, default 3 min, one action fires, and nothing if you already answered), `keyword` (only messages with your keywords open the burst; whole words, accents and case ignored), `unanswered` (a message left without your reply for N minutes or hours) and `schedule` (a summary at a fixed time such as `mon-fri 18:00` or a 5-field cron, covering the messages since the previous one).
- **Groups:** by default a group calls you only when someone **mentions you** or **replies to you**; ask for "every message" to get all (a busy group is then limited to one notice every 30 minutes, the rest joins the next notice).
- **Actions:** `notify` (a fixed notice: who, how many, how long without your reply), `suggest_reply` (a suggested reply you can copy) and `summarize` (schedule only). Suggestions and summaries are written by a separate run with **no tools** that sees only a context pack built by the daemon: the chat's messages, your earlier replies there, and the sessions and files you chose (files only inside `assistant.sessions.roots`). Audio is transcribed; images and documents are described as not seen.
- **No invented facts:** the run answers with one JSON object with the keys `summary`, `draft`, `basis` (entries with `excerpt` and `sources`), `gaps` and `confidence` (`high`, `medium` or `low`), and the daemon checks, character by character, only what can be checked: numbers, links, e-mails, phones, the cited base and leaks. Unsupported items are sent back once, then marked `[confirm]`, or you get only the fixed notice. Every suggestion ends with a line saying only numbers, links, e-mails and cited sources were checked. Read the draft before you send it.
- **Limits:** optional active hours; 10 actions per hour and 60 per day per watch by default; three failures in a row pause the watch and tell you.
- **Create and change by conversation:** "Create a watch called Acme: monitor Bruno, Carla and the team group; wait 3 minutes of silence; if I take longer than 3 minutes to answer, send me a suggested reply; weekdays 8 to 20." The assistant passes the names as you said them; the **daemon** finds the candidates and sends a card with numbered options and masked numbers. Nothing is saved before your answer, and the card expires in 30 minutes. Changes ("add Pedro, silence 5 min") also come as a card with before and after. The commands `/watches` and `/watch pause|resume|delete NAME` act at once without the model.
- **Terminal:**

  ```bash
  wa watch add --name Acme --target "Bruno=+55 11 90000-0000" --target "Team=TEAMALIAS" \
    --action suggest_reply --silence 3 --grace 3 --hours "mon-fri 08:00-20:00" --context-path ./notes
  wa watch add --name Deadlines --target "Bruno=ALIAS" --trigger keyword --keywords "deadline,urgent"
  wa watch add --name Daily --target "Team=TEAMALIAS" --trigger schedule --schedule "mon-fri 18:00" --action summarize
  wa watch list [--all]   wa watch show NAME   wa watch edit NAME [...]   wa watch pause|resume NAME   wa watch rm NAME --yes   wa watch fires [NAME]
  ```

  `--hours` and `--schedule` use English day abbreviations (`sun`, `mon`, `tue`, `wed`, `thu`, `fri`, `sat`, or `0` to `6` with 0 = Sunday; ranges like `mon-fri`, lists like `mon,wed`), `all` or `daily` for every day, `weekdays` for Monday to Friday, and (for `--hours` only) `always` for no restriction; a schedule also accepts a 5-field cron expression.
- **Teams chats.** Watches can also target Microsoft Teams chats with `--target LABEL=teams:ACCOUNT:CHATID` (list ids with `wa watch teams-chats --account ACCOUNT`), through the separate Teams CLI (`teams`), which must be installed. Pin its path with `assistant.watch.teamsCommand` (changing it needs your code). With `suggest_reply` the daemon drafts the reply, then sends you a card with the exact text; `1` sends it once through the Teams CLI, `2` drops it, anything else is an adjustment. The chat must be in the Teams CLI's approved list; the daemon never approves anything. A watch can also forward work requests to one Claude Code session (`--work-session <id>`, terminal only): a tool-less run decides whether the message asks for work, and the session receives a clearly labelled, fixed-text note that tells it not to reply to the other person and to ask you first.
- `wa doctor` lists watches, their last outcome and warns about failures, overdue bursts and a stuck read cursor. Watches live in `agent.sqlite`, survive restarts and never act twice on the same burst.

## 15. Group assistant

Answers questions in one WhatsApp group instantly, for you and the people you allow, and can change the times of listed routines. It is separate from the self chat and configured explicitly (`assistant.groups[]`, at most 5 groups).

```bash
wa agent group list
wa agent group set <group-jid> --name "Property search" --sender +5511900000000 \
  --file /Users/me/notes/context.md --schedule daily-report --max-per-hour 12 [--browser] [--skill name] [--disable]
wa agent group remove <group-jid>
wa agent group replay <group-jid> --since 17:24 [--limit 10]
wa agent group trace list|show [run]
```

- Adding or widening a group asks for your authenticator code. Per group: `allowedSenders` (you are always allowed), `contextFiles` (files, folders or `*` in a file name that the daemon attaches as read-only context; sensitive folders such as `.ssh`, `.aws`, `.config`, `.claude` and the state directory are refused), `schedules` (routines the assistant may reschedule), `maxRepliesPerHour` (default 12, up to 60), `maxPhotosPerHour` (default 20; 0 disables listing photos), `browser` (default `false`), `skills` and `purpose`.
- In the group, people ask in plain words. Small talk between people gets no answer. Voice notes from allowed people are transcribed the same way as yours and answered in text. `replay` answers messages that got no reply (daemon down, a failure) without answering anything twice.
- Photos: the assistant may post up to 4 photos of a listing it read, only images whose URL the web tools returned in that answer; the daemon downloads, shrinks to 1600 px without metadata and signs the caption.
- **Browser and skills.** `--browser` gives the group a headless browser; `--skill` loads your skills as instructions (a skill grants no tool). Both are loosening and need your code. If a person asks for something that needs your account on a site, the assistant may ask you to open a logged window: you get the sites, the minutes and the reason in your own chat, and only your code opens it (30 minutes by default, 2 h at most, 3 asks per hour). Only the cookies of those sites are copied to a temporary private profile deleted after the run; the window is read-only (no buying, paying or forms) and its screenshots are never posted. `WA_GROUP_BROWSER` pins the browser executable.
- **Shopping list group.** `--purpose shopping_list` makes the group a shared list instead of a research group: people say what ran out or what they bought, and the assistant changes the list through five closed tools that reach only that group's list (200 items). Turning it on is a loosening.
- `/pause` stops the group assistant too.

## 16. Backends and usage

`assistant.backends` is an ordered queue (1 to 8 entries) of ways to run the model, with failover. The default is one `claude-cli` entry, `claude-1`, on the `~/.claude` account, serving all task classes (`assistant-turn`, `aux-no-tools`, ...). Other kinds:

- `claude-cli` with a `configDir`: another Claude Code account (adding one is a loosening). Exactly one `claude-cli` entry must have `configDir: null`.
- `agent-cli`: a Cursor Agent account in an isolated `workDir`; no WhatsApp tools on the child (text only through the daemon). Login: `agent login`.
- `openai-http`: a local OpenAI-compatible gateway on loopback, text only; the API key is stored with `wa 9router key set` (Keychain, never in config).
- `ninerouter`: the same gateway as a provider of the main harness (`baseUrl` over https, or http only on loopback or a private tailnet), with optional `capabilities` overrides. With `lastResort: true` the entry only answers while every other entry of the class is out for at least `lastResortWaitMinutes`; see [GROK-FALLBACK.md](GROK-FALLBACK.md).

`/usage` in your chat, and `wa doctor`, report each backend: Claude accounts through `claude -p /usage`, others by login and block state. When the plan limit is reached, the assistant says when it can run again and stops launching runs until then. `wa doctor` shows the running, approved and proposed queues with the login command for each kind.

### Claude account tools

When `cca` (claude-code-account-switcher) is installed, the assistant's runs get its MCP server (`cca mcp`) as `cca`, next to `wa` and `wa-perm`. The tools are `cca_status` and `cca_recommend` (pre-approved reads) and `cca_swap` and `cca_undo` (T1 in an untainted run, T2 with a card to you in a tainted one). The server enforces the safety: only a registered account measured now in both windows with real headroom, the same backup and identity check as the terminal, who asked in the swap journal, a WhatsApp message on every swap. If `cca` is missing or its server fails to start, nothing else changes. Delegated and group runs never get it.

## 17. Operations

### Kill switch

| Layer    | How                                                                                | Effect                                                              |
| -------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Chat     | `/pause` (or `/cancel` for only the current request)                               | Pauses and cancels the current run. Resuming needs your code.       |
| CLI      | `wa agent pause [--reason text]`                                                   | Same as `/pause`.                                                   |
| CLI      | `wa agent kill`                                                                    | Cancels every running request, denies pending approvals and pauses. |
| File     | create `<state>/PAUSE`                                                             | The assistant reports itself paused while the file exists.          |
| Config   | `wa agent disable`                                                                 | Stops it; stays off across restarts.                                |
| System   | `wa uninstall` (or `launchctl bootout gui/$(id -u)/com.wa-agent-assistant.daemon`) | Stops launchd from restarting the daemon.                           |
| WhatsApp | remove the device in **Linked devices** on the phone                               | Cuts everything, including the daemon's session.                    |

Resume with `wa agent resume` or `/resume`. A message you send while paused is **not** replayed. Automatic protection: after `assistant.limits.circuitBreakerFailures` (3) failed requests in a row it pauses itself and tells you.

### Limits and cost

The assistant uses your Claude Code login (subscription), not an API key. `ANTHROPIC_API_KEY` and other provider variables are **removed** from the environment of the `claude` child, and `wa doctor` warns if `ANTHROPIC_API_KEY` is set in the daemon's environment.

- Per run: `runner.maxTurns` (250, up to 2000), `maxBudgetUsdPerRun` (`null`), `wallClockSec` (600, up to 7200), `idleSec` (120, up to 1800).
- Per hour: `limits.runsPerHour` (20, up to 10000). Per day: `limits.dailyBudgetUsd` (5; `null` removes the cap, a loosening), the sum of run costs of the last 24 hours. Replies: `limits.repliesPerMinute` (12, up to 600), a separate limiter so the assistant never uses up the budget of messages to other people.
- When a limit stops it, the answer says what stopped, when it comes back (local time) and which setting is involved; while stopped, a reply quoting a message about a session still reaches that session's inbox without the model.
- The adjustable limits change from the panel's Settings screen or with `wa agent set <key> <value>` (for example `wa agent set assistant.limits.runsPerHour 200`); raising one asks for the authenticator code, on WhatsApp when the command has no terminal. See [CONFIGURATION.md](CONFIGURATION.md#changing-the-limits).
- `/status` and `wa agent status` show the current spend. Costs are as reported by `claude`; this project does not measure them independently.

### Diagnostics

```bash
wa doctor                  # core checks, plus assistant checks when assistant.enabled
wa agent status
wa agent runs --limit 5    # recent runs and failure reasons
wa agent trace list|show   # what each run did: trigger, tools called, reply sent or not
wa agent approvals         # recent approval requests
wa daemon logs -n 100
wa install status
```

`wa doctor` adds, when the assistant is enabled: Node version, `claude` version and login, whether `ANTHROPIC_API_KEY` is set, `ffmpeg`, the transcriber, text-to-speech, the LaunchAgent plist and launchd state, the workspace permissions, the session browser, the doorbell, watches, backends, and a macOS privacy (TCC) probe from your terminal only. Each non-OK line prints a fix. `wa doctor accept <id>` records that you already decided about a known warning (for example FileVault off) so it stops nagging; `wa doctor revoke <id>` undoes it. Common problems are in [TROUBLESHOOTING.md](TROUBLESHOOTING.md).

To test without your phone: `wa agent simulate "<text>" [--capture] [--audio file] [--age sec] [--forwarded] [--id sim:xyz]` injects a synthetic request through the **real** pipeline (policy, queue, runner, approvals, redaction); `--capture` prints the replies instead of sending them. It is CLI-only, audited, unavailable to the assistant or MCP, and spends real quota unless the request is a command.

### Other operational features

- **Restart from WhatsApp.** With `assistant.restart.enabled` (default `false`), `wa_daemon_restart` asks for your authenticator code in your own chat and, after a preflight (a recent green-tests marker, at most one restart per `minIntervalMin`), restarts the launchd job.
- **Diary.** `wa_diary_summary` lets the assistant report counts of recent problems (denied approvals, tool errors, session errors) by kind, with no message text.
- **Local code requests.** Other local programs can ask you for an authenticator code over WhatsApp without the model seeing it: [OWNER-CHANNEL.md](OWNER-CHANNEL.md).

## 18. Uninstall

```bash
wa uninstall                  # remove the LaunchAgent and the MCP registration
wa uninstall --purge-config   # also delete config.json (asks unless --yes)
```

Options: `--no-mcp`, `--label <label>`, `--yes`. The WhatsApp session, the database, media and the assistant's data are **kept**. To remove everything: `wa memory export --out notes.json` first if you want your notes, then `wa logout --yes --purge-data` (unlinks the device and erases local chats and messages; the audit log is kept), and delete the state directory (`~/.wa-agent` or `$WA_AGENT_HOME`).

## 19. Security posture and residual risks

The design goal: a hostile message, web page, file or session transcript that reaches the model must not be able to make it do anything you did not approve.

- **Only you can trigger it:** your own chat, from you, not forwarded, not an echo of its own reply (an outbound ledger of message ids is written before each send), not a duplicate, not stale.
- **Tiers and approvals:** the daemon decides, not the model. Hard-deny rules for protected paths and dangerous shell patterns win over everything. Unknown tools default to "ask".
- **Isolation of the child process:** `claude` runs with no user settings, hooks, skills or other MCP servers than the two the daemon builds, an allowlist for built-in tools (none by default), permission decisions routed to the daemon, an environment allowlist, a sandbox for any shell (fails closed, no network domains) and deny rules for the state directory, credentials, browser data and shell history. Bash and web access are off unless you turn them on.
- **Human gate:** loosening anything needs your authenticator code, which the assistant can never satisfy.
- **Taint tracking:** a run that read chats, messages, contacts, groups, media, drafts, a forwarded message, a session transcript or an unverified note gets no automatic T1 approvals and its memory writes need approval.
- **Output hygiene:** replies go only to your own chat, are scanned for secrets, split and rate limited, and everything is audited (metadata only, never message text).

What it does **not** protect you from:

1. **Anything else running as your macOS user is not contained.** The sandbox protects the state directory from the assistant's child process, not from another process of your user (a malicious package, a coding agent with a shell): it can read `auth/` and the databases directly and start its own daemon with a copy of your session. The approved-config digest detects accidental damage, not a determined rewrite. See [SECURITY-MODEL.md](SECURITY-MODEL.md).
2. **On non-macOS systems the human gate is off by default** and the installer does not apply.
3. **The model can be misled.** It can say something false or ask you for an approval that looks reasonable. Read the approval summary: the text and the recipient are what will run. Keep `policy.mode` at `readonly` or `draft` unless you need `send`, and keep the allowlist short.
4. **Reading is broad.** T0 tools read every stored chat and, with the default empty `assistant.sessions.roots`, every Claude Code project transcript. A hijacked run cannot send that to a third party without an approval, but it can put it into a reply to you. Narrow `sessions.roots`.
5. **Secret redaction is pattern-based.** Assignments and known token shapes are caught, and prose such as "the password is Tr0ub4dor" when the value mixes letters with digits or symbols; a value made only of letters, or split by spaces, passes.
6. **The user-scope MCP registration is global** (section 2).
7. **Replies waiting to be sent are not persisted** and a restart can drop them (they live in memory for 10 minutes).
8. **Ban risk is unchanged:** the assistant's replies are real messages from your account to yourself.

If something here matters to you, test it with `wa agent simulate` and report what you find.
