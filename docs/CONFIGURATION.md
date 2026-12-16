# Configuration reference

All settings live in `<state>/config.json` (mode 0600). The state directory is `$WA_AGENT_HOME`, or `~/.wa-agent` if unset; the `--home <dir>` flag of `wa` and `wa-mcp` overrides both. The file has three top-level keys:

- `policy`: what agents and clients may do (always present, safe defaults).
- `assistant`: the optional [assistant layer](ASSISTANT.md) (off by default).
- `language`: the language of replies and command output, `"en-US"` (default) or `"pt-BR"`. See [Language](#language).

Rules that apply to both:

- **Strict.** Unknown keys, wrong types and out-of-range values are rejected with a message that names the key (`policy.<key>` or `assistant.<key>`). Nothing is converted silently.
- **Defaults.** Omitted keys take the defaults below; present values are never altered.
- **Loosening needs a code.** Changes that make things more permissive (higher limits, a bigger allowlist, `humanGate: "off"`, enabling Bash, ...) need your authenticator code (the [human gate](ASSISTANT.md#6-the-authenticator-code-human-gate)); stricter changes apply silently.

Edit the file by hand or use the CLI:

```bash
wa policy show                          # effective policy
wa policy set <key> <value...>          # validates, writes atomically, asks the running daemon to reload
wa policy allow 5511900000000           # add recipients to the allowlist
wa policy disallow 5511900000000        # remove them
```

`wa policy set` accepts list values comma-separated or space-separated, and booleans as `true|false|on|off|yes|no`. If the daemon is not running the change applies at next start. The `assistant` key has no generic CLI setter; its registered keys (see "Changing the limits") change with `wa agent set <key> <value>`, the others by editing the file, then reload with `kill -HUP <pid>` (pid from `wa daemon status`) or `wa daemon restart`.

Environment variables: `WA_AGENT_LANG` (language, see below), `WA_AGENT_HOME` (state directory), `XDG_CONFIG_HOME` (Linux and WSL2: where the systemd user units are written, `$XDG_CONFIG_HOME/systemd/user`, default `~/.config/systemd/user`), `WA_MCP_TOKEN` (bearer token for `wa-mcp --http`, at least 24 characters), `WA_GROUP_BROWSER` (browser executable for the group assistant). `WA_RUN_TOKEN` and `WA_NOTIFY_TOKEN` are set by the daemon for the assistant's child processes and are not for you to set.

## Language

`language` is a top-level string: `"en-US"` (default) or `"pt-BR"`. The spellings `en` and `pt` are accepted and normalized. Any other value is rejected with a message listing the supported ones.

The language in force is chosen in this order: the `WA_AGENT_LANG` environment variable, then `language` in `config.json`, then `en-US`. An unsupported value in the environment variable is ignored and `wa doctor` warns about it.

The key is not part of the approved configuration: changing it never loosens anything, so it does not ask for the authenticator code. Change it with `wa lang set <locale>` or `/lang <locale>` in the chat (see [I18N.md](I18N.md#choosing-the-language)); a running daemon picks it up on reload without a restart. `wa install --language <locale>` writes it into a new config.

## `policy`

| Key                                | Type                                          | Default                            | Meaning                                                                                                                                       |
| ---------------------------------- | --------------------------------------------- | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `mode`                             | `readonly` \| `interact` \| `draft` \| `send` | `readonly`                         | How much agents may do. Each mode includes the previous one.                                                                                  |
| `dryRun`                           | boolean                                       | `false`                            | Validate, rate-limit and audit writes but never execute them; results report `dry_run`.                                                       |
| `allowedRecipients`                | string[]                                      | `[]`                               | Phone numbers (at least 8 digits) or JIDs that visible actions may target. Empty means everything is denied. `"*"` is rejected.               |
| `allowGroups`                      | boolean                                       | `false`                            | Allows group targets and group administration.                                                                                                |
| `groupSendConfirmation`            | `always` \| `off`                             | `always`                           | `always`: every send or change in a group waits for your yes on WhatsApp. `off`: groups follow the allowlist rule with no card (a loosening). |
| `groupsWithoutConfirmation`        | string[]                                      | `[]`                               | Group JIDs (`...@g.us`) that skip the card; each must also be in the allowlist. Adding one is a loosening.                                    |
| `rateLimits.perMinute`             | integer >= 1                                  | `6`                                | Sends per minute, account-wide.                                                                                                               |
| `rateLimits.perHour`               | integer >= 1                                  | `60`                               | Sends per hour.                                                                                                                               |
| `rateLimits.perDay`                | integer >= 1                                  | `300`                              | Sends per day.                                                                                                                                |
| `rateLimits.perChatPerMinute`      | integer >= 1                                  | `3`                                | Sends per minute to one chat.                                                                                                                 |
| `rateLimits.interactionsPerMinute` | integer >= 1                                  | `30`                               | Shared limit for react, typing and mark-read (no jitter).                                                                                     |
| `rateLimits.jitterMinMs`           | integer >= 0                                  | `800`                              | Minimum random delay before each send.                                                                                                        |
| `rateLimits.jitterMaxMs`           | integer >= `jitterMinMs`                      | `3500`                             | Maximum random delay before each send.                                                                                                        |
| `mediaRoots`                       | string[] (absolute)                           | `["<state>/outbox"]`               | The only directories media may be sent from. Canonicalized; may not be the state directory, a parent of it or `auth/`.                        |
| `maxMediaBytes`                    | integer >= 1                                  | `67108864` (64 MiB)                | Largest file to send or download.                                                                                                             |
| `agentMayConfirmDrafts`            | boolean                                       | `false`                            | Lets agents confirm drafts. Off: confirm with `wa draft confirm`.                                                                             |
| `humanGate`                        | `dialog` \| `off`                             | `dialog` on macOS, `off` elsewhere | Whether owner-only and loosening actions need your authenticator code. Setting it to `off` is itself a loosening.                             |
| `humanGateMacDialog`               | boolean                                       | `false`                            | Use the native macOS popup as the gate channel instead of the code. Turning it on needs the code.                                             |

Example profiles:

```json
{ "policy": { "mode": "readonly" } }
```

Read-only (the default): summarize, search, triage. Nothing to configure.

```json
{ "policy": { "mode": "interact", "allowedRecipients": ["5511900000000"] } }
```

Interact: also mark as read, react, star, pin, mute, archive. Reactions and typing are visible to others, so they still need an allowlisted chat.

```json
{
  "policy": {
    "mode": "draft",
    "allowedRecipients": ["5511900000000", "5511911111111"],
    "rateLimits": { "perMinute": 3, "perChatPerMinute": 2 }
  }
}
```

Draft: the agent prepares messages; each waits for confirmation. Drafts expire after 15 minutes.

```json
{
  "policy": {
    "mode": "send",
    "dryRun": true,
    "allowedRecipients": ["5511900000000", "120363000000000000@g.us"],
    "allowGroups": true,
    "rateLimits": {
      "perMinute": 3,
      "perHour": 20,
      "perDay": 100,
      "perChatPerMinute": 2,
      "jitterMinMs": 1500,
      "jitterMaxMs": 5000
    }
  }
}
```

Send with an allowlist and conservative limits. Start with `dryRun: true` and switch it off once `wa audit` looks right.

## `assistant`

Every key is optional. Examples show only what is worth changing. See [ASSISTANT.md](ASSISTANT.md) for what each area does.

### Top level, trigger, runner, session, limits, reply

| Key                                                 | Default                                              | Notes                                                                                                                                                                                                                 |
| --------------------------------------------------- | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`                                           | `false`                                              | Master switch.                                                                                                                                                                                                        |
| `replyPrefix`                                       | `""`                                                 | Optional reply signature, at most 32 characters, no control characters.                                                                                                                                               |
| `timezone`                                          | `null`                                               | IANA zone, e.g. `"Europe/London"`; `null` = the computer's.                                                                                                                                                           |
| `lateMessages`                                      | `"act"`                                              | `act` or `ask`.                                                                                                                                                                                                       |
| `humanVoice.enabled`                                | `false`                                              | Pacing of the assistant's messages; also `delayMinMs` 1000, `delayMaxMs` 3500, `minGapSec` 3, `coalesceWindowSec` 5, `noRepeatWindowMin` 10, `composingPresence` true, `dropPrefixOnNotices` false.                   |
| `trigger.maxRequestAgeSec`                          | `300`                                                | Older requests are ignored.                                                                                                                                                                                           |
| `trigger.acceptKinds`                               | all of `text`, `voice`, `audio`, `image`, `document` | Kinds that may trigger a run.                                                                                                                                                                                         |
| `trigger.coalesceWindowMs`                          | `1500`                                               | Messages within this window join one request.                                                                                                                                                                         |
| `trigger.maxQueue`                                  | `5`                                                  | Requests waiting while one runs.                                                                                                                                                                                      |
| `trigger.bareImageWaitMs`                           | `30000`                                              | Wait for a caption message after a bare photo (max 120000; `0` = none).                                                                                                                                               |
| `runner.command`                                    | `null`                                               | Path of `claude`; `null` resolves it at start.                                                                                                                                                                        |
| `runner.model`                                      | `"sonnet"`                                           | Model alias. `runner.fallbackModel` defaults to `null`.                                                                                                                                                               |
| `runner.effort`                                     | `"medium"`                                           | `low`, `medium`, `high`, `xhigh`, `max`.                                                                                                                                                                              |
| `runner.maxTurns`                                   | `250`                                                | Up to 2000.                                                                                                                                                                                                           |
| `runner.maxBudgetUsdPerRun`                         | `null`                                               | USD cap per run; `null` = none.                                                                                                                                                                                       |
| `runner.wallClockSec` / `idleSec`                   | `600` / `120`                                        | Kill after this long overall / without output.                                                                                                                                                                        |
| `runner.permissionMode`                             | `"auto"`                                             | `auto` or `default`.                                                                                                                                                                                                  |
| `runner.workspaceDir`                               | `null`                                               | Absolute path; `null` = `<state>/assistant/workspace`.                                                                                                                                                                |
| `runner.builtinTools`                               | `[]`                                                 | Built-in Claude tools to allow.                                                                                                                                                                                       |
| `runner.allowBash`                                  | `false`                                              | A loosening.                                                                                                                                                                                                          |
| `session.rotateAfterTurns` / `rotateAfterIdleHours` | `40` / `12`                                          | Model conversation rotation.                                                                                                                                                                                          |
| `session.rotateAtContextPercent`                    | `60`                                                 | Percent of the model's context window (40 to 85), as Claude reports it at the end of a turn, above which the next turn starts a new session with a summary. Inactive when the usage is not reported. Neutral.         |
| `continuity.recentMessages`                         | `20`                                                 | Literal recent messages (5 to 50) handed to a new session. Neutral.                                                                                                                                                   |
| `continuity.maxSummaryChars`                        | `3000`                                               | The continuity summary is cut at this length (1000 to 8000). Neutral.                                                                                                                                                 |
| `continuity.inWhatsapp`                             | `true`                                               | The WhatsApp conversation also gets the summary at rotation, in addition to the 24-hour window. Neutral.                                                                                                              |
| `taintJudge.enabled` | `false` | The independent content judge (see SECURITY-MODEL.md). Off: marks stay as they always were. On: third-party text judged safe by a separate no-tools run stops marking the turn. Registered: `wa agent set assistant.taintJudge.enabled true` (also `1`, `on`, `yes`; `false`, `0`, `off`, `no` to turn it off) or the Settings area (panel). Turning it on loosens, so it asks the authenticator code (on WhatsApp when the command has no terminal); turning it off is free. It applies at once, with no restart, and writes an audit row. |
| `taintJudge.model` / `taintJudge.effort` | `claude-haiku-5-5` / `low` | Model and effort of the judge run. Neutral. Not registered: edit the file. |
| `taintJudge.timeoutSec` | `25` | A verdict that does not arrive in this time counts as unsafe (the mark stays). Neutral. Registered (`wa agent set`, Settings area), applies at once. |
| `taintJudge.maxConcurrent` | `2` | Judge runs at the same time (1 to 8). Neutral. Registered (`wa agent set`, Settings area), applies at once. |
| `taintJudge.maxItemsPerTurn` | `12` | Texts judged for one turn; the rest keep the mark. Neutral. Registered (`wa agent set`, Settings area), applies at once. |
| `taintJudge.maxChars` | `1600000` | A text longer than this is not judged (500 to 4000000): the mark stays. The default is 400,000 tokens at the estimate of 4 characters per token (the repository has no token counter). The judge model's own context window is the effective ceiling: a text over it makes the run fail and the mark stays. Neutral. Registered (`wa agent set`, Settings area), applies at once. |
| `taintJudge.cacheMinutes` / `taintJudge.cacheEntries` | `720` / `500` | In-memory verdict cache by the hash of the text. Neutral. Registered (`wa agent set`, Settings area), applies at once. |
| `webChannel.enabled`                                | `false`                                              | The panel chat as a second channel (ADR 0005). Turning it on is a loosening and is done from the terminal; the Settings screen only shows it (read-only item `web_channel`).                                          |
| `webChannel.approvalFallbackSec`                    | `60`                                                 | Seconds without an answer in the chat before an approval card also goes to WhatsApp (15 to 600), or `null` = never. Neutral.                                                                                          |
| `webChannel.maxImageMb` / `maxDocumentMb`           | `10` / `25`                                          | Largest photo (1 to 25) and document (1 to 64) the chat accepts. Raising either is a loosening.                                                                                                                       |
| `webChannel.fileQuotaGb`                            | `5`                                                  | Space for the chat's files, in gigabytes (0.5 to 50). Neutral.                                                                                                                                                        |
| `webChannel.fileWarnPercent`                        | `80`                                                 | Percent of the quota at which one warning notice is raised (50 to 100). Neutral.                                                                                                                                      |
| `webChannel.skillDirs`                              | `[]`                                                 | Absolute folders whose skills (`<folder>/<skill>/SKILL.md`) the panel chat offers after a `/`. Empty = the `.claude/skills` folder of `sessions.workDir`. Only names and descriptions are read. Neutral.              |
| `limits.runsPerHour`                                | `20`                                                 |                                                                                                                                                                                                                       |
| `limits.dailyBudgetUsd`                             | `5`                                                  | `null` = no cap (a loosening). A configuration without the key keeps 5. `wa install` writes `null` into a new configuration for a subscription login and `5` for an API key; an existing file is never given the key. |
| `limits.repliesPerMinute`                           | `12`                                                 |                                                                                                                                                                                                                       |
| `limits.circuitBreakerFailures`                     | `3`                                                  | Failures in a row before it pauses itself.                                                                                                                                                                            |
| `reply.maxPartChars` / `maxParts`                   | `3000` / `6`                                         | Reply splitting.                                                                                                                                                                                                      |
| `reply.typingIndicator`                             | `true`                                               |                                                                                                                                                                                                                       |
| `alerts.planUsagePercent`                           | `80`                                                 | One notice when an account's plan use reaches this percent (50 to 100), or `null` = off. Neutral: changing it never asks for the code.                                                                                |
| `alerts.dailyTurns`                                 | `150`                                                | One notice when the owner's turns in a local day reach this number (20 to 20000), or `null` = off. Neutral.                                                                                                           |

#### Changing the limits

The adjustable limits (the registered keys, such as `limits.runsPerHour`, `limits.dailyBudgetUsd`, `trigger.maxQueue`, `alerts.*`) change in three ways, and all stay available:

- Edit `config.json` and reload (`kill -HUP <pid>` or `wa daemon restart`). Tightening applies at once; loosening (raising a limit, turning a limit off) needs the authenticator code.
- Use the Settings area (the panel, or any client of the owner-only routes `assistantConfigGet`, `assistantConfigPropose`, `assistantConfigConfirm`, `assistantConfigCancel`, `accountUsage`). A change that tightens or is neutral applies at once and takes effect without a restart. A change that loosens is held for 10 minutes until it is confirmed with the authenticator code; the code is never stored or logged, five wrong codes lock the gate like anywhere else, and the held change is dropped if the configuration changed meanwhile.
- Use the command `wa agent set <key> <value>` (below), with the same ranges and the same code rule as the Settings area.

`limits.runsPerHour` cannot be turned off. The assistant itself, a delegated session and an MCP client never change configuration.

#### `wa agent set`

```bash
wa agent set assistant.limits.runsPerHour 200       # a number inside the range of the key
wa agent set assistant.alerts.dailyTurns off        # off, only where the key can be turned off
wa agent set assistant.runner.wallClockSec default  # back to the default
```

The key is the full path of a registered key (`wa agent set --help` lists them with their range). The value is checked against the registry range and the strict schema of the assistant, written to `config.json`, adopted as the approved configuration and applied to the running daemon without a restart, with an audit row. Lowering a limit, or changing a neutral key, needs no code. Raising a limit asks for the authenticator code: typed in the terminal or, when the command has no terminal, requested from you on WhatsApp (the command waits up to 10 minutes), with the same hourly cap on requests as `wa policy set`. Keys outside the registry (such as `runner.allowBash`) are refused.

Current ceilings (the minimums did not change): `limits.runsPerHour` 10000, `limits.repliesPerMinute` 600, `limits.circuitBreakerFailures` 100, `runner.maxTurns` 2000, `runner.wallClockSec` 7200, `runner.idleSec` 1800, `trigger.maxQueue` 100, `trigger.maxRequestAgeSec` 86400, `alerts.dailyTurns` 20000, `session.rotateAfterTurns` 1000 and `session.rotateAfterIdleHours` 720. The defaults did not change.

#### Read-only items

`assistantConfigGet` also returns `readOnly`: the settings the screen shows but never edits. Each item is `{ id, value, details? }` in a closed vocabulary of product states and counts. It never carries an internal name (`dryRun`, `groupsAllowed`), a raw value of the configuration (`readonly`, `dialog`, `auto`) or free text, so a client can translate every word.

| `id`              | `value`                                  | `details` (name: values)                                                                                                                |
| ----------------- | ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `send_policy`     | `read_only`, `with_confirmation`, `free` | `simulation`: `on`, `off`. `recipients`: count. `groups`: `blocked`, `with_confirmation`, `free`. `groups_without_confirmation`: count. |
| `gate`            | `on`, `off`                              | `mac_confirmation`: `on`, `off`.                                                                                                        |
| `shell_access`    | `on`, `off`                              | none                                                                                                                                    |
| `accounts_queue`  | count of accounts in the queue           | none                                                                                                                                    |
| `permission_mode` | `automatic`, `manual`                    | none                                                                                                                                    |
| `tool_tiers`      | count of tools with a changed tier       | none                                                                                                                                    |
| `web_channel`     | `on`, `off`                              | none                                                                                                                                    |

A count is a non-negative whole number. The vocabulary is fixed in code (`READ_ONLY_VOCABULARY`) and pinned by a test that walks every input combination.

### Approvals, memory

| Key                                                 | Default         | Notes                                                                           |
| --------------------------------------------------- | --------------- | ------------------------------------------------------------------------------- |
| `approvals.ttlSec`                                  | `3600`          | Validity of an approval request, read for every request. The Settings key.      |
| `approvals.ttlMinutes`                              | `10`            | Older key. Read only when `ttlSec` is absent from the file (`ttlMinutes * 60`). |
| `approvals.reviveWindowHours`                       | `24`            | A late answer can revive an expired request within this window.                 |
| `approvals.reviveConfirmMinutes` / `preauthMinutes` | `10` / `10`     | Validity of the "are you sure?" question and of the one-use preauthorization.   |
| `approvals.reviveMaxTier` / `plainReplyMaxTier`     | `"T2"` / `"T2"` | Highest tier a revival / a plain short answer may decide (`T0`, `T1`, `T2`).    |
| `approvals.reviveT3WithTotp`                        | `false`         | Allow reviving T3 with a second code.                                           |
| `approvals.reactionApprove`                         | `false`         | A thumbs up / down on the request message decides it.                           |
| `approvals.codeLength`                              | `4`             | 4 to 8.                                                                         |
| `approvals.allowRunScope`, `tiers.overrides`        | `false`, `{}`   | Not implemented: any other value is rejected.                                   |
| `memory.maxEntries`                                 | `500`           |                                                                                 |
| `memory.maxEntryChars`                              | `2000`          |                                                                                 |
| `memory.injectBudgetChars`                          | `8000`          |                                                                                 |

### Voice: `audio` and `tts`

| Key                                                                   | Default                                                                                        | Notes                                                                                |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `audio.enabled`                                                       | `true`                                                                                         |                                                                                      |
| `audio.maxSeconds` / `maxBytes`                                       | `600` / `26214400`                                                                             | Refused before download above this.                                                  |
| `audio.language`                                                      | `"pt"`                                                                                         | `"auto"` or a code such as `en`, `pt-BR`.                                            |
| `audio.tempo`                                                         | `1`                                                                                            | 1 to 2.                                                                              |
| `audio.echoTranscript`                                                | `true`                                                                                         | Send the corrected reading back first.                                               |
| `audio.transcriber.kind`                                              | `"whisper-cpp"`                                                                                | or `"transcribe-cli"`.                                                               |
| `audio.transcriber.fallback`                                          | `true`                                                                                         | Use `transcribe-cli` if whisper.cpp fails or is missing.                             |
| `audio.transcriber.model` / `timeoutSec` / `command`                  | `"small"` / `900` / `null`                                                                     | For `transcribe-cli` (`tiny`, `base`, `small`, `medium`, `large`, `turbo`).          |
| `audio.transcriber.whisperCpp.model`                                  | `"large-v3-turbo-q8_0"`                                                                        | Also `large-v3-turbo-q5_0`, `large-v3-turbo`, `large-v3`, `medium`, `small`, `base`. |
| `audio.transcriber.whisperCpp.command` / `modelDir` / `timeoutSec`    | `null` / `null` / `300`                                                                        | `null` = search the usual paths / `~/.local/share/wa-agent/models`.                  |
| `audio.correction.enabled` / `model` / `effort` / `timeoutSec`        | `true` / `"claude-haiku-5-5"` / `"low"` / `20`                                                 | Transcript correction run.                                                           |
| `audio.vocabulary.enabled`                                            | `true`                                                                                         | Whisper initial prompt and corrector vocabulary.                                     |
| `tts.enabled`                                                         | `true`                                                                                         |                                                                                      |
| `tts.engine` / `fallback`                                             | `"piper"` / `true`                                                                             | Also `"mlx-audio"` and `"say"`.                                                      |
| `tts.piper.model` / `speed` / `sentenceSilence` / `timeoutSec`        | `"pt_BR-faber-medium"` / `1.0` / `0.3` / `600`                                                 | Speed 0.8 to 1.3.                                                                    |
| `tts.piper.python` / `modelDir`                                       | `null` / `null`                                                                                | `null` = under `~/.local/share/wa-agent/`; custom paths are a loosening.             |
| `tts.mlxAudio.*`                                                      | model `mlx-community/Kokoro-82M-bf16`, voice `pm_alex`, `langCode` `p`, speed 1.0, timeout 900 | Optional engine; `python`, `hfHome`, `refAudio` default `null`.                      |
| `tts.say.voice` / `rate`                                              | `"Luciana"` / `null`                                                                           | macOS `say` fallback.                                                                |
| `tts.maxChars` / `maxPartSeconds` / `maxTotalSeconds` / `bitrateKbps` | `20000` / `300` / `1800` / `32`                                                                |                                                                                      |

### Sessions, notices, inbox, unlock, Cursor

| Key                        | Default                           | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessions.roots`           | `[]`                              | Absolute paths; empty = every project of the Claude config directory.                                                                                                                                                                                                                                                                                                                                                                       |
| `sessions.denyPatterns`    | `["**/.ssh/**", "**/secrets/**"]` | Always wins.                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `sessions.activeWindowSec` | `300`                             | Recent-activity window used to decide whether a session looks live.                                                                                                                                                                                                                                                                                                                                                                         |
| `sessions.delegatedMode`   | `"auto"`                          | Default and ceiling: `readonly`, `approve-each`, `auto`.                                                                                                                                                                                                                                                                                                                                                                                    |
| `sessions.maxTurnsPerRun`  | `250`                             | Up to 1000.                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `sessions.stuckNoticeMin`  | `20`                              |                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `sessions.whenLive`        | `"warn"`                          | `warn`, `force`, `refuse`.                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `sessions.workDir`         | `null`                            | `null` = `<state>/work-sessions`.                                                                                                                                                                                                                                                                                                                                                                                                           |
| `sessions.browser.enabled` | `true`                            | Also `executablePath` (`null`), `retentionDays` 7, `maxOutputMb` 200.                                                                                                                                                                                                                                                                                                                                                                       |
| `sessions.mcpAccess`       | `false`                           | Not implemented.                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `notify.enabled`           | `true`                            | Also `wake` `"relay_and_assistant"` (or `"relay"`), `progressEnabled` false, `maxDepth` 2, `maxWakesPerHour` 10, `wakeFallbackSec` 120, `questionTtlHours` 24, and `secretLink` (the temporary unredacted link of `wa notify --kind secret_link`: `enabled` true, `allowedHosts` `["*.ts.net","127.0.0.1","localhost","100.64.0.0/10"]`, `defaultTtlSec` 120, `maxTtlSec` 600, `maxChars` 300, `perSessionPerHour` 10, `globalPerHour` 30). |
| `inbox.enabled`            | `false`                           | Also `maxPerHour` 30, `retentionDays` 7, `messageTtlHours` 24 (max 72), `maintenanceSession` null, `readCheckMinutes` 10, `wakeSessions` true, `wakeObserveMs` 8000, `openSessions` [], `openWaitSec` 120, `openFallbackResume` true.                                                                                                                                                                                                       |
| `unlock.maxExpiryMinutes`  | `720`                             | `null` = no ceiling.                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `cursorSessions.enabled`   | `true`                            | Also `projectsRoots` null, `agentCommand` null, `defaultForce` true, `maxConcurrent` 3.                                                                                                                                                                                                                                                                                                                                                     |
| `restart.enabled`          | `false`                           | Also `launchdLabel` `"com.wa-agent-assistant.daemon"`, `markerMaxAgeMin` 360, `minIntervalMin` 15.                                                                                                                                                                                                                                                                                                                                          |
| `watch.teamsCommand`       | `null`                            | Absolute path of the Teams CLI; `null` = search.                                                                                                                                                                                                                                                                                                                                                                                            |
| `doctor.acceptedWarnings`  | `[]`                              | Managed by `wa doctor accept`.                                                                                                                                                                                                                                                                                                                                                                                                              |

### Routines

Routines are not configured here: an external scheduler (the `amesh` CLI; see [Optional external tools](INTEGRATIONS.md#optional-external-tools) for what it must implement) stores and runs them. The cron expression of a routine is evaluated in the time zone that scheduler uses; this project does not set or convert one. See [ASSISTANT.md](ASSISTANT.md#13-routines).

### Backends and groups

`backends` is an array of 1 to 8 entries, each with a unique `id` (`^[a-z0-9][a-z0-9-]{0,31}$`) and a `kind`. The default is a single `claude-cli` entry:

```json
{ "assistant": { "backends": [{ "id": "claude-1", "kind": "claude-cli", "configDir": null }] } }
```

| Kind          | Fields                                                                                                                                                                                                                         |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `claude-cli`  | `configDir` (`null` = `~/.claude`; exactly one entry must be `null`), `classes`.                                                                                                                                               |
| `agent-cli`   | `workDir` (required, absolute), `command`, `model`, `classes`.                                                                                                                                                                 |
| `openai-http` | `baseUrl` (loopback only, default `http://127.0.0.1:20128/v1`), `model` (required), `keyRef` (`keychain:9router`), `classes`.                                                                                                  |
| `ninerouter`  | `baseUrl` (https, or http on loopback / a private tailnet; default `http://127.0.0.1:20128`), `model` (required), `keyRef`, `capabilities`, `classes`, `lastResort` (default `false`), `lastResortWaitMinutes` (default `15`). |

`groups` is an array of at most 5 group-assistant entries, managed by `wa agent group set`:

```json
{
  "assistant": {
    "groups": [
      {
        "jid": "120363000000000000@g.us",
        "name": "Property search",
        "allowedSenders": ["+5511900000000"],
        "contextFiles": ["/Users/me/notes/context.md"],
        "schedules": ["daily-report"],
        "maxRepliesPerHour": 12,
        "maxPhotosPerHour": 20,
        "browser": false,
        "skills": [],
        "purpose": "research",
        "enabled": true
      }
    ]
  }
}
```

Limits per group: 20 senders, 20 context files, 10 schedules, 10 skills, `maxRepliesPerHour` up to 60, `maxPhotosPerHour` up to 100; `purpose` is `research` (default) or `shopping_list`.
