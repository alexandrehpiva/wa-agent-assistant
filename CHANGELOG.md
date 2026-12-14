# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- The assistant no longer sends a message prepared for another person before the owner has seen it: when asked to prepare, gather or write something for an outside contact, it shows the exact message (the whole sequence, with the attachments that go with it) and waits for a clear yes; if an attachment cannot be sent it says so first instead of sending the text alone.
- A panel chat message that carries an attached file or pasted image now counts as the owner's words like a typed-only message, so the assistant can leave a note in a session's box from it (it answered `not_owner_chat`). A recording still does not. What reaches the session is the stored typed text, never the model's.
- Turning on the closed-panel notification failed on real browsers: they add `expirationTime` to the subscription and the panel refused it with a 400. The panel now accepts it and the page sends only the address and keys.
- The closed-panel switch now says when the browser itself could not reach its push service (for example Brave with Google push messaging off) instead of the generic "try again" message.
- The panel chat now lets the owner send messages while the assistant is working: Send appears beside Stop as soon as there is something to send, and the message waits in the queue (the server already queued it; only the panel blocked the send).
- Pressing "Tratar no chat" on a pending item no longer pre-fills the chat field with a default sentence; the item is attached as a chip and the field stays empty (or keeps what the owner was already typing).
- The voice transcript fixer no longer turns one client's name into another's (for example Poché into Tamaí). The learned vocabulary could file one name's spellings as "heard as" of a similar-sounding name (and the fixer is told to prefer the listed spelling), so a single wrong correction fed the next ones. A spelling that sounds like another term of the vocabulary, or that is listed under two terms, is now dropped when the list is built and is not stored when learned; the fixer rules also say that the listed name of another client is never a recognition error.
- The history of a pending item in the panel now shows the newest entry on top, as the note under it says; it was listed oldest first.

### Changed

- WhatsApp gets the same reference idea as the panel chat. A reply of the assistant quotes the owner's message it answers (WhatsApp's reply bubble, on the first part) when the owner wrote again while the turn worked; a reply right under his last message carries no quote, and a quote the daemon cannot find never stops the reply.
- WhatsApp quoted text is no longer cut. A quoted message or a hop of the quote chain enters whole up to 8,000 characters (24,000 for the whole chain); a longer one enters as a line that says the text is NOT included, with its size and the `wa_read_message` call that reads it (in pages), never an excerpt.
- Text being written in the panel no longer gets lost when the system closes the installed app in the background (battery saving on Android and iOS). The chat draft moved from session storage to local storage, written on every change, and the message box of each subject page now keeps its own draft the same way; both come back filled when the app opens and clear when the message is sent.
- A panel chat message that quotes an earlier message now counts as the owner's typed words even when the quoted answer read third-party text (or came from a session's report); the run is tainted instead. Before, quoting such a message made the session box refuse the owner's request with `not_owner_chat`.
- A panel chat message that points at pending items now counts as the owner's typed words too (the session box accepts it, and the run takes the `web_owner` trigger). The run is tainted, because the dossiers of those items hold third-party text. Files, recordings and quotes of tainted answers still do not count.
- The panel chat can quote up to 20 messages at once. The quote block above the message box lists one item per quote, each with its own close button; from the third item on it keeps the height of two and scrolls inside. Tapping a quote (in the block or inside a sent bubble) scrolls the history to the original and highlights it; a bubble that quotes several shows all of them.
- The panel's message box (subject page) is one line to start with: the microphone sits in the same row as the box and Send is an icon button, like the WhatsApp field. The box grows with the text up to eight lines and only then scrolls.

### Added

- The panel can notify with the panel closed (Web Push, W3C standard, VAPID). A new switch in the bell's settings, "Avisar com o painel fechado", asks for the browser's permission from the owner's own click, subscribes the device and shows its state (on, blocked by the browser, no support, needs HTTPS, or on iPhone the panel must be installed on the home screen); it is off by default. When something the bell also lists arrives (an assistant message or file, a request for a yes or a code, a new pending item) and no panel window is in front of the owner, each subscribed device gets a system notification with the same short title and description, and tapping it opens the panel at the chat message or the pending item. The panel server sends it in the background with a time limit (a failure never delays the chat), once per item and only while it is fresh, with high urgency and a 1 hour TTL for requests for a yes or a code. It follows the assistant's chat on its own while a device is subscribed, even with every browser closed. New owner-only routes `GET /api/push/key`, `POST /api/push/subscriptions`, `POST /api/push/subscriptions/remove` and `POST /api/push/presence`; the endpoint must be https on port 443, not an IP or local name; at most 10 devices, and one the push service reports as gone (404, 410) is removed. The VAPID keys are made by the server on first use and kept in `vapid.json` in the panel state directory (mode 0600); subscriptions are in a new `push_subscriptions` collection. New dependency `web-push` 4.0.0 (MPL-2.0, audited clean), used in one file behind a port. No new setting or environment variable. Needs the panel on HTTPS (the `tailscale serve` address). See `packages/panel/README.md` and ADR 0009.
- The panel has a notification bell in the top bar. It counts what the owner has not read and opens a list (short title, description and time; unread ones stand out, with "mark all as read"). It lists a new assistant message or file in the chat (which also covers what a work session reports through the assistant), an approval or a code the assistant is waiting for, and a new pending item; no new source was added to the daemon. Clicking an item opens the chat at that message, or the subject page at the pending item, and marks it read. A new item plays a short two-note chime (Web Audio, no sound file) and vibrates where the browser supports it, except for what the owner just sent and what is already in front of him (tab focused and chat open, or the subject page of the item), which is only listed as read. The sound starts after the first touch (browsers refuse it before). Sound and vibration are on by default and can be turned off in the bell's settings; the browser's own notification is off by default and asks for permission only when the owner turns it on. The list (at most 100 items), the read marks and the choices stay in the browser's local storage, and an item already seen is never listed or sounded twice after a reconnection or reload.
- Files a session sends with `wa notify --attach` now also appear in the panel chat, as an assistant message with the file and the same caption that went to WhatsApp. The copy is made after the WhatsApp send and a failure of it never affects the delivery. A file above the panel's size limit is not copied; the message carries the caption and a note that the file went to WhatsApp.
- Pasting a picture or a document into the assistant's box attaches it, the same as the clip button (same upload, limits and chips); pasted text is untouched. The subject and pending chips above the box now have more room before the text field.
- The panel's left list and the right chat can be resized by dragging their edge (or with the arrow keys; Home and a double click restore the default). The widths are kept in the browser and never go past what the screen leaves for the middle area.
- When a message the owner quotes in the panel chat quotes others itself, those enter the prompt too, in a cascade: breadth first, up to three links from the owner's choice and at most 20 extra messages, never repeated. Each cascade item is marked `cascade_depth` and `cited_by` (the item numbers that quote it), the intro says they are background and not the owner's choice, and the same trust rules apply (a tainted one taints the run).
- Quoted messages no longer enter the prompt cut. A text the owner chose enters whole (up to 8,000 characters each and 24,000 together, the shortest first); a longer one, and every cascade item, enters as a `<quoted_message_ref>` with its id, author, trust mark and size but no text, because a model handed a piece of a text tends to answer from the piece and skip the lookup. Two read-only tools read what a reference stands for: `wa_chat_get_message` (the whole text in pages, with `nextOffset`) and `wa_chat_quote_chain` (the chain of quotes as references, by depth and limit). Their answers carry the trust mark of the message, and reading one that is not clean taints the run. The chat instructions teach the lookup.
- A reply of the assistant in the panel chat now quotes the owner's message it answers when the conversation moved on while it worked (another message came after it); when the owner's message is still the last one the reply sits right under it and carries no quote.
- The panel chat can quote up to 20 messages at once. `chat.send` takes `replyToIds` (the older `replyToId` still works and is joined to the list without duplicates); a message carries `replyTos` (all quotes, in the order chosen) besides `replyTo` (the first). They are stored in the new `channel_messages.reply_tos_json` column (existing quotes are copied into it on open). The turn gets every quoted text: one quote is the same `<quoted_message>` block as before; several are one `<quoted_messages>` block with each item numbered, its author, its trust mark, its text and its files, and a closing line when long texts had to be shortened (60,000 characters shared, 20,000 per item). A tainted answer among the quotes taints the run and the turn does not take the `web_owner` trigger.
- What a session says to the owner on WhatsApp outside a panel turn (its reports and notices, the delegation events, and what the assistant answers after a session's notice wakes it) is also copied to the panel chat, as an assistant message. The WhatsApp delivery is unchanged; the copy is skipped when the panel chat is off.
- The panel chat's `/` menu now offers the skills found in the configured folders (`webChannel.skillDirs`; empty = the `.claude/skills` folder of `sessions.workDir`) next to the assistant's commands, with an origin tag. It opens above the box over its whole width, also for a `/` that starts a later word, and searches the name (first) and the description, ignoring case and accents. The first option is selected and the list scrolls.
- `wa agent set <key> <value>` changes one adjustable assistant setting from the command line (a number, `off` where allowed, or `default`), for example `wa agent set assistant.limits.runsPerHour 200`. It uses the same registry range, strict schema and authenticator code rule as the panel's Settings screen: lowering or neutral changes apply at once, raising a limit asks for the code (in the terminal, or on WhatsApp when the command has no terminal, through `assistant.settings.update` in the actions a command without a terminal may ask for) and the change is applied to the running daemon without a restart and audited. New owner-only route `agentSettingUpdate`.
- `assistant.trigger.maxQueue` (5, 1 to 100) and `assistant.trigger.maxRequestAgeSec` (300, 1 to 86400) are registered adjustable settings (Settings screen and `wa agent set`); raising either asks for the code, as the human gate already classified them. The run queue now reads `maxQueue` at each request, so a change applies at once.
- Settings of the panel chat and of the conversation continuity (all neutral except where noted): `assistant.webChannel.enabled` (false; turning it on is a loosening, done from the terminal and shown read only on the Settings screen), `approvalFallbackSec` (60, 15 to 600 or `null`), `maxImageMb` (10) and `maxDocumentMb` (25; raising either asks for the code), `fileQuotaGb` (5) and `fileWarnPercent` (80), `assistant.session.rotateAtContextPercent` (60), and `assistant.continuity.recentMessages` (20), `maxSummaryChars` (3000) and `inWhatsapp` (true). They are registered in the shared contract and on the Settings screen (a switch shows as a checkbox). The chat's channel ports, file store port and message, event and route schemas are in `@wa-agent/contracts` and `src/core`; nothing reads the new keys yet.
- `panel` module: 21 new `wa_panel_*` tools and two extended ones, 27 in all. Reads: `wa_panel_subject_get`, `wa_panel_groups`, `wa_panel_compare`, `wa_panel_find_similar`, `wa_panel_changes`; `wa_panel_subjects` takes `groupId` and `includeRedirects` and more states, and `wa_panel_events` takes `kinds`, `from` and `to`. Organization writes, one small reversible step each: `wa_panel_group_create`, `wa_panel_group_edit`, `wa_panel_group_archive`, `wa_panel_subject_create`, `wa_panel_subject_rename`, `wa_panel_subject_edit`, `wa_panel_subject_move`, `wa_panel_subject_state`, `wa_panel_events_move`, `wa_panel_pending_rename`, `wa_panel_session_link`, `wa_panel_session_unlink`, `wa_panel_subject_redirect`. Controls: `wa_panel_batch` (up to 50 steps, all or nothing, with a preview), `wa_panel_undo` and `wa_panel_propose`. All are tier T0. The panel client sends `X-Panel-Actor` and translates the panel's refusals (`locked`, `version_conflict`, `rule_violation`, `undo_blocked`, `rate_limited`) into en-US and pt-BR texts with the structured code and details beside them.
- `settings` module: owner-only routes (`assistantConfigGet`, `assistantConfigPropose`, `assistantConfigConfirm`, `assistantConfigCancel`, `accountUsage`) to read and change the adjustable limits. Tightening applies at once, without a restart; loosening is held for 10 minutes until it is confirmed with the authenticator code. The assistant, sessions and MCP clients cannot reach them.
- `assistant.alerts.planUsagePercent` (80) and `assistant.alerts.dailyTurns` (150): one informational notice when an account's plan use or the day's turns reach the threshold, none when `null`.
- The daily dollar limit can be turned off (`limits.dailyBudgetUsd: null`, a loosening). `wa install` writes `null` into a new configuration for a subscription login and `5` for an API key; it asks in a terminal when it cannot tell and keeps 5 otherwise.

### Changed

- The ceiling of `limits.runsPerHour` is now 10000 (was 2000)
- The confirmation window cap (denied for 10 minutes after too many confirmation requests) now defaults to 300 per 10 minutes instead of 3
- Higher ceilings for the adjustable limits, in the registry of `@wa-agent/contracts` and in the strict schema of the assistant (the minimums and all defaults are unchanged): `limits.runsPerHour` 120 to 2000, `limits.repliesPerMinute` 60 to 600, `limits.circuitBreakerFailures` 10 to 100, `runner.maxTurns` 1000 to 2000, `runner.wallClockSec` 1800 to 7200, `runner.idleSec` 600 to 1800, `alerts.dailyTurns` 1000 to 20000, `session.rotateAfterTurns` 200 to 1000 and `session.rotateAfterIdleHours` 72 to 720. Raising a limit still asks for the authenticator code. The contract snapshot was regenerated; the contract version is unchanged.
- The panel chat now counts as the owner for what you type in it: a turn made only of typed text (no attached file, recording, pending item or quote of a tainted answer) gets the new `web_owner` run trigger, so the assistant can leave a note in a session's box (and move it), schedule routines, retire a session and ask for a daemon restart, as it does for your own WhatsApp chat. Earlier panel messages can be relayed by id, verified against the chat's own store (owner role, no attachment, admitted by the pipeline). Other panel turns keep the plain `web` trigger and still answer `not_owner_chat`; loosening anything, bypass grants, watches and the group-send card are unchanged.
- A command run without a terminal can now ask for the authenticator code on WhatsApp up to 300 times per hour (was 3). The cap stays, the code is still required, and the other limits are unchanged: one pending request at a time, 24 hours before a denied or expired request is asked again, and 10 minutes of waiting.
- `wa agent web-channel enable` can now be done without a terminal: the authenticator code is requested from the owner on WhatsApp (same mechanism and limits as `wa policy set`) and the command waits up to 10 minutes. The terminal prompt is unchanged and the code is still required.
- The approval validity (`assistant.approvals.ttlSec`, shown on the Settings screen) is now the deadline the approval service and the permission tool use, read for every request. Its default stays 60 minutes (3600 s), which is what the service always used; before, the screen read a key the service ignored. A file that has only `ttlMinutes` keeps its deadline. The Settings range is 1 to 120 minutes.
- A title is trusted as the owner's text only when the owner wrote it last (`titleBy`, else `createdBy`): a subject the owner created and the assistant renamed, and a folder name written by the assistant or a session, are now marked as unverified in the panel tools and in the block of every turn.
- The panel tools never copy the panel's error message to the model: every refusal gets the catalog text of its code (en-US and pt-BR), with the structured code and details beside it.
- The read-only items of the Settings read carry product states and counts in a closed vocabulary (see `docs/CONFIGURATION.md`), not internal names or raw values.
- `wa install` accepts the yes word of the chosen language (`s` or `sim` in pt-BR) and writes the daily dollar limit as off only when the whole account queue is paid by subscription.
- A run that calls a panel write or control tool is no longer marked as tainted, because their answers hold only ids, numbers and states; the next message resumes the same Claude session. The panel read tools still taint the run.

## [0.4.0] - 2026-12-11

### Fixed

- The CLI no longer reports "launchd manages the daemon and it has not answered" when the daemon is only busy. A silent but connected socket now means a live daemon with an occupied event loop: commands wait for it (30 s, in 3 s attempts) instead of timing out after 1 s, never kickstart launchd for it, never spawn a second daemon, and `wa db` guards and the daemon lock treat it as running. A refused or missing socket still means "down", as before.
- The daemon no longer leaves clients without an answer for seconds. The once-a-minute inbox sweep (expiry, retention, rejected notices, waiting-note doorbells) now lists directories asynchronously and never overlaps itself, and a session scan reads the assistant's own session ids and the archived ids once per scan instead of once per transcript (about 1,000 queries of 800 rows each per scan).
- The assistant no longer sends a client or project request to the maintenance session just because it needs a recipient or group allowed, an authenticator code or a WhatsApp send. It goes to the session of that subject, which runs `wa policy allow` itself; only the assistant's own matters, the daemon, the Claude accounts and the subjects panel go to the maintenance session. The persona version was bumped so open sessions pick the rule up.

### Added

- The daemon logs `event_loop_stall` (with `lagMs`) when its event loop is blocked for a second or more, so a stall can be tied to the minute it happened.
- `panel` module: `wa_panel_subjects`, `wa_panel_events`, `wa_panel_post`, `wa_panel_resolve`, `wa_panel_view_publish` and `wa_panel_view_update` tools that let the assistant's model and MCP clients list subjects, post notes and pending items, resolve them and publish views in the optional subjects panel (`wa-agent-assistant-panel`) through its local HTTP API. They fail closed with a clear message when the panel is not installed. `WA_PANEL_HOME` selects the panel folder.
- Every owner turn carries a `<subjects_panel>` block, built by the daemon, with the open subjects and open pending items of the subjects panel (up to 1,500 characters, "and N more" when cut) and a line telling the assistant to keep the panel current when you say something was resolved or changed, in the panel or by message. The panel is read with a 1.5 s deadline and cached for 20 s; if it is absent or slow, the block is left out silently. Text you did not write is marked as unverified data, without blocking directives. Texts in en-US and pt-BR.

## [0.3.0] - 2026-12-11

### Added

- The assistant can read and swap the Claude Code accounts through the `cca` MCP server (`cca mcp`, from claude-code-account-switcher), when `cca` is installed. The server is added to the assistant's `--mcp-config` next to `wa` and `wa-perm` and never to delegated or group runs; a run does not fail if it does not start. `cca_status` and `cca_recommend` are pre-approved (T0); `cca_swap` and `cca_undo` are T1 in an untainted run and T2 (a card to the owner) in a tainted one. The server itself only swaps to a registered account measured now with real headroom and tells the owner on every swap. The persona asks for `requestedBy: "whatsapp-assistant"`.

## [0.2.0] - 2026-12-10

### Added

- Configurable communication language (`en-US` default, `pt-BR`): `language` key in `config.json`, `WA_AGENT_LANG` environment variable, `wa lang` and `wa lang set`, the `/lang` chat command, a "Language" line in `wa doctor` and `wa install --language`. Chat commands and answers are accepted in both languages.
- Account usage read from the Claude account manager (`cca status --json`): `/usage` shows every account, including the one in the active slot, and falls back to the last measurement with its age.
- Owner messages are kept while every Claude account is at its limit and resumed at the earliest reset, with one notice to the owner.
- Last-resort role for gateway backends (for example a Grok model through an OpenAI-compatible gateway), used only after every Claude account has been out for a while; off by default, reported by `wa doctor`.
- When a short answer (such as "a") is relayed to a session, the question the assistant had asked is attached as context, and the assistant is told to say what the chosen option means.

### Fixed

- A usage block stays with the account that hit it instead of following the slot after an account swap.
- `/usage` finds the `claude` binary the same way the runner does.
- Two races in the assistant chain integration tests.

## [0.1.0] - 2026-12-09

Initial public release.

### Added

#### Daemon, CLI and MCP server

- Local daemon that owns one WhatsApp Web session (Baileys), reachable only over a unix socket (mode 0600) inside a 0700 state directory, with a SQLite message store, reconnection with backoff and a refusal to fight another instance of the same session.
- `wa` CLI: login by QR code or pairing code, logout, status, doctor, daemon management, chats, messages, search, contacts, groups, new-message polling and long-poll wait, media download, number check, read receipts, reactions, star, pin, mute, archive, typing, send (text, media, location, contact, poll), reply, forward, edit, delete, drafts, group administration, aliases, policy, audit, MCP configuration printer, `--json` output and stable exit codes.
- `wa-mcp` MCP server with 45 core tools (one per API method), two read-only resources (`wa://status`, `wa://policy`), three tool profiles (`full`, `readonly`, `assistant`), stdio and Streamable HTTP transports on `127.0.0.1` with bearer-token authentication and Host/Origin checks, and structured errors with actionable hints.
- Third-party text delivered as data in `untrusted_*` fields, with strict validation of ids, mimetypes and reactions.

#### Safety and privacy

- Read-only policy by default with four modes (`readonly`, `interact`, `draft`, `send`), a recipient allowlist that fails closed, account-wide and per-chat rate limits with jitter, dry-run mode, media root and size limits, and conditional group sends confirmed one by one on WhatsApp.
- Drafts with a separate confirmation step; confirmation by agents is off unless enabled.
- Audit log of every write attempt (metadata only, never message text).
- Human gate for loosening settings and owner-only actions, satisfied by an authenticator (TOTP) code typed in the terminal or sent over WhatsApp; the seed is stored only in the macOS Keychain.
- Encryption at rest for the databases and the WhatsApp session (SQLCipher, key in the Keychain), verified online backups, restore and rollback (`wa db`).
- Owner channel protocol that lets other local programs ask the owner for a confirmation code over WhatsApp without a model seeing it.

#### Assistant layer (optional, off by default)

- Self-chat assistant: requests from your own chat run a restricted headless `claude`, with chat commands handled by the daemon (`/status`, `/pause`, `/resume`, `/cancel`, `/retry`, `/new`, `/usage`, `/help`), tiered tool approvals (T0 to T3) answered in WhatsApp or on the Mac, taint tracking for runs that read third-party content, a process sandbox, per-run, hourly and daily limits, a circuit breaker and a layered kill switch.
- Automatic retry of interrupted runs, late-message recovery, simulated requests for testing, run traces and `wa agent` administration.
- Memory: durable notes with full-text search and version history, standing directives, working memory by subject, export and import.
- Voice: local transcription with whisper.cpp and a fallback transcriber, transcript correction, vocabulary hints, reading of any stored message (text, voice, photo, document, video), and spoken replies with a local text-to-speech engine (Piper, optional mlx-audio, macOS `say` fallback).
- Claude Code sessions: list, search and read sessions; delegate messages or new work in restricted headless runs (`readonly`, `approve-each`, `auto`); session inbox with signed notes, hook and doorbell; bypass grants after an authenticator code; an isolated headless browser for sessions.
- Notices from sessions and local tools: `wa notify` with questions, final reports and attachments, and `wa notify --source <label>` for local programs that are not Claude Code sessions.
- Watches over WhatsApp and Microsoft Teams chats (silence, keyword, unanswered and scheduled triggers) with notices, suggested replies and summaries checked against their sources.
- Group assistant for selected groups: research answers, shared shopping list, optional browser and skills, photo posting, replay of unanswered messages and run traces.
- Routines through an external scheduler, Cursor Agent chats and inbox, Claude Code transcript continuity, VS Code quit by authenticator code, daemon restart from WhatsApp (off by default) and a problem diary.
- Ordered backend queue with failover across Claude accounts, Cursor Agent and OpenAI-compatible gateways, with usage reporting.
- `wa install` / `wa uninstall` for a macOS LaunchAgent and MCP registration, and `wa doctor` checks for every part of the assistant.

#### Project

- TypeScript (strict, ESM) on Node 24 or newer, layered modules that talk through `src/core` contracts with the rule enforced by a test, Biome, Vitest with fakes (no live WhatsApp), madge cycle check, lefthook hooks, Conventional Commits enforced by commitlint, and CI.
- Documentation: README, MCP reference, assistant guide, configuration reference, troubleshooting, development guide, architecture, security model and encryption runbook.

[Unreleased]: https://github.com/alexandrehpiva/wa-agent-assistant/compare/v0.4.0...HEAD
[0.4.0]: https://github.com/alexandrehpiva/wa-agent-assistant/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/alexandrehpiva/wa-agent-assistant/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/alexandrehpiva/wa-agent-assistant/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/alexandrehpiva/wa-agent-assistant/releases/tag/v0.1.0
