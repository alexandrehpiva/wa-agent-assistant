# Architecture

WhatsApp Agent Assistant is a local **daemon** that owns exactly one WhatsApp Web session, plus thin front ends (the `wa` CLI and the `wa-mcp` MCP server) that talk to it over a local socket. On top of the daemon sits an optional **assistant**: a headless model run that you talk to from your own WhatsApp chat.

This document explains how the source is layered, how a request travels through the system, what is stored where, how modules plug in, how the layering is enforced, and why the main design choices were made. The security consequences of this design are in [SECURITY-MODEL.md](SECURITY-MODEL.md).

Related documents: [MCP.md](MCP.md) (tools), [ASSISTANT.md](ASSISTANT.md) (the assistant), [CONFIGURATION.md](CONFIGURATION.md), [DEVELOPMENT.md](DEVELOPMENT.md), [INTEGRATIONS.md](INTEGRATIONS.md), [OWNER-CHANNEL.md](OWNER-CHANNEL.md), [ENCRYPTION-RUNBOOK.md](ENCRYPTION-RUNBOOK.md).

## Contents

- [System overview](#system-overview)
- [Modules and responsibilities](#modules-and-responsibilities)
- [Allowed dependencies](#allowed-dependencies)
- [Process model](#process-model)
- [Contracts in `src/core`](#contracts-in-srccore)
- [Data flow of the main journeys](#data-flow-of-the-main-journeys)
- [Storage](#storage)
- [Extension points](#extension-points)
- [Packages and the rule between them](#packages-and-the-rule-between-them)
- [How the boundaries are enforced](#how-the-boundaries-are-enforced)
- [Design decisions](#design-decisions)

## System overview

```mermaid
flowchart TB
  subgraph front["Front ends (thin clients, no WhatsApp logic)"]
    MCP["wa-mcp (src/mcp)<br/>MCP over stdio or local HTTP"]
    CLI["wa (src/cli)<br/>commander CLI"]
  end
  CLIENT["DaemonClient (src/client)<br/>WaApi over a unix socket"]
  subgraph daemon["Daemon process (src/daemon)"]
    SRV["HTTP RPC server on a unix socket"]
    SVC["WaService (src/service)<br/>implements WaApi"]
    POL["PolicyEngine (src/policy)"]
    STORE["SqliteStore (src/store)"]
    DRV["BaileysDriver (src/driver)"]
    ASST["Assistant runtime (src/agent and modules)<br/>only when assistant.enabled"]
  end
  CORE["src/core<br/>contracts and pure helpers"]
  MCP --> CLIENT
  CLI --> CLIENT
  CLIENT -- "POST /rpc/method" --> SRV
  SRV --> SVC
  SVC --> POL
  SVC --> STORE
  SVC --> DRV
  DRV <--> WA(("WhatsApp"))
  SVC <--> ASST
  CORE -. "imported by every layer" .- SVC
```

Three ideas shape everything else:

1. **One owner of the session.** Only the daemon talks to WhatsApp. Front ends never open the session, so there is one connection, one policy, one rate-limit ledger and one audit log.
2. **A single contract.** Every capability a client can use is a method of the `WaApi` interface in `src/core`. The real implementation (`WaService`), the socket client (`DaemonClient`) and the test fakes all implement it, so the CLI and the MCP server are mechanical adapters.
3. **Layers talk through contracts.** Modules depend on interfaces in `src/core` and receive their collaborators by constructor injection. Only the composition root (`src/daemon`, `src/modules.ts`) knows concrete classes.

## Modules and responsibilities

Each directory under `src/` is a module. The first group is the product core, the second is the assistant and its optional features.

### Product core

| Module    | Responsibility                                                                                                                                                                                             |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `core`    | Contracts and pure helpers: `WaApi`, `WaDriver`, `Store`, domain types, JID helpers, error codes, the untrusted-data helpers, log redaction, the one place that reads environment variables. No I/O logic. |
| `policy`  | Policy and assistant configuration schemas (zod), `PolicyEngine` (mode, allow-list, rate limits, jitter), media-root validation.                                                                           |
| `store`   | SQLite implementation of `Store`, forward-only migrations, the database driver layer with encryption, backup, restore and the encrypt/decrypt and session migrations.                                      |
| `driver`  | `WaDriver` implementation on top of Baileys: connection and reconnect policy, message and entity mapping, media, session credentials.                                                                      |
| `service` | `WaService`: implements `WaApi`. Chat resolution, input schemas, the policy pipeline, drafts, audit, media guard, group-send confirmation, actor context.                                                  |
| `daemon`  | Process lifecycle: paths, config load and hot reload, pid lock, the unix-socket HTTP server, assistant composition, logging, the human-gate wiring, bridges to local programs.                             |
| `client`  | `DaemonClient` (implements `WaApi` over the socket), `ensureDaemon`, launchd awareness.                                                                                                                    |
| `mcp`     | MCP server: one tool per `WaApi` method plus module tools; stdio and Streamable HTTP transports; tool profiles; the permission and notify stdio servers.                                                   |
| `cli`     | The `wa` command line, rendering, terminal input, `wa doctor`, the `db`, `totp` and `daemon` commands.                                                                                                     |
| `install` | LaunchAgent plist, MCP registration, doctor checks (CLI only, no RPC).                                                                                                                                     |
| `secrets` | macOS Keychain access (TOTP seed, database key), the TOTP implementation and attempt gate, and the "secret screens" that claim a reply containing a code before it is stored.                              |

### Assistant and optional features

| Module                                                                   | Responsibility                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent`                                                                  | The self-chat assistant: inbox and loop guard, run queue, runner and launch profile, approvals and tiers, human gate, reply sender, redactor, `agent.sqlite` store.                                                                                                 |
| `memory`                                                                 | Assistant notes (SQLite, FTS5), history and injection into a turn.                                                                                                                                                                                                  |
| `sessions`                                                               | Search, read and delegate to your Claude Code sessions; the `notify` feature (session or local tool to account owner).                                                                                                                                              |
| `inbox`                                                                  | Hand your WhatsApp messages to a Claude Code session through a signed spool and a hook.                                                                                                                                                                             |
| `unlock`                                                                 | Per-target permission grants for delegated sessions, authorised by authenticator code.                                                                                                                                                                              |
| `watch`                                                                  | Watches: daemon-evaluated triggers that produce a suggestion for the owner's chat.                                                                                                                                                                                  |
| `audio`, `tts`                                                           | Voice-note conversion and transcription; text-to-speech replies. Both sit behind ports so the engines are replaceable.                                                                                                                                              |
| `owner-channel`                                                          | Local socket protocol that lets another local program ask the account owner for an approval code over WhatsApp ([OWNER-CHANNEL.md](OWNER-CHANNEL.md)).                                                                                                              |
| `group-assistant`                                                        | Optional assistant that answers inside one configured group, with a restricted toolset.                                                                                                                                                                             |
| `routines`                                                               | Chat-driven scheduled routines through a port.                                                                                                                                                                                                                      |
| `browser`                                                                | Detection and setup of a local Chromium-family browser for browser-using features.                                                                                                                                                                                  |
| `claude-continuity`, `cursor-sessions`, `editor-control`, `diary`, `ops` | Small feature modules: continue a Claude Code session, read editor sessions, quit an editor behind the human gate, a problem diary, a guarded daemon restart.                                                                                                       |
| `panel`                                                                  | Optional subjects panel adapter: the 28 `wa_panel_*` tools to read subjects, folders and history, post notes and pending items, organize the panel in reversible steps, batches and proposals, publish views and notify the owner directly. Fails closed if absent. |
| `settings`                                                               | Settings area routes (owner only): read and change the adjustable limits, hold what loosens a limit for the authenticator code, plan usage of the accounts.                                                                                                         |
| `modules.ts`                                                             | The single list of assistant modules ([Extension points](#extension-points)).                                                                                                                                                                                       |

## Allowed dependencies

The matrix below is `ALLOWED` in `tests/architecture/boundaries.test.ts`: a module may import only the modules in its row, apart from the documented exceptions. `daemon` and the root `modules.ts` are the composition root and may import anything.

| Module                                                                                                                                                                                | May import                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `core`                                                                                                                                                                                | nothing                                                                                              |
| `policy`, `store`, `driver`, `audio`, `browser`, `client`, `memory`, `secrets`, `diary`, `ops`, `claude-continuity`, `cursor-sessions`, `editor-control`, `routines`, `owner-channel` | `core`                                                                                               |
| `panel`                                                                                                                                                                               | `core`                                                                                               |
| `settings`                                                                                                                                                                            | `core`, `policy`                                                                                     |
| `tts`                                                                                                                                                                                 | `core`, `audio`                                                                                      |
| `service`                                                                                                                                                                             | `core`, `policy`                                                                                     |
| `sessions`                                                                                                                                                                            | `core`, `policy`                                                                                     |
| `mcp`                                                                                                                                                                                 | `core`, `client`, `policy`, `service`                                                                |
| `agent`                                                                                                                                                                               | `core`, `audio`, `memory`, `policy`                                                                  |
| `group-assistant`                                                                                                                                                                     | `core`, `policy`, `agent`                                                                            |
| `inbox`                                                                                                                                                                               | `core`, `cli`, `daemon`                                                                              |
| `unlock`                                                                                                                                                                              | `core`, `cli`                                                                                        |
| `watch`                                                                                                                                                                               | `core`, `cli`, `agent`                                                                               |
| `install`                                                                                                                                                                             | `cli`, `core`, `daemon`, `policy`                                                                    |
| `cli`                                                                                                                                                                                 | `(root)`, `browser`, `client`, `core`, `daemon`, `install`, `policy`, `secrets`, `service`, `unlock` |
| `daemon`, `(root)`                                                                                                                                                                    | everything (composition)                                                                             |

```mermaid
flowchart BT
  core
  policy --> core
  settings --> core
  settings --> policy
  store --> core
  driver --> core
  service --> policy
  service --> core
  client --> core
  mcp --> client
  mcp --> service
  mcp --> policy
  agent --> memory
  agent --> audio
  agent --> policy
  memory --> core
  audio --> core
  daemon["daemon (composition)"] -.-> service
  daemon -.-> store
  daemon -.-> driver
  daemon -.-> agent
  cli --> client
  cli --> daemon
```

Two structural rules sit on top of the matrix. First, the **inner layers** (`core`, `policy`, `store`, `driver`, `audio`, `tts`) must never import an outer layer (`cli`, `client`, `daemon`, `mcp`, `install`, `service`, `agent`, `sessions`, `memory`, `secrets`, `unlock`). Second, the few imports that do not follow the matrix are listed one by one as **exceptions**, each with a written reason, under a fixed ceiling (see [How the boundaries are enforced](#how-the-boundaries-are-enforced)).

Typical reasons for an exception: a module's CLI file needs the CLI context and renderer (`memory/cli.ts` imports `cli`), a descriptor registers its subcommands on the CLI program, or the MCP process needs the daemon's path resolver to find the state directory.

## Process model

```mermaid
flowchart LR
  subgraph user["Your OS user"]
    subgraph D["wa daemon (one per state directory)"]
      RPC["RPC server<br/>unix socket 0600"]
      WAS["WhatsApp session"]
      AS["assistant runtime<br/>(optional)"]
    end
    CLI["wa (short-lived)"]
    MCPS["wa-mcp stdio<br/>(spawned by an MCP client)"]
    MCPH["wa-mcp --http<br/>127.0.0.1:8765 + bearer token"]
    CH["claude -p child<br/>(one run, own process group)"]
    PERM["wa-mcp --perm<br/>(permission tool)"]
    NOT["wa-mcp --notify<br/>(delegated session)"]
  end
  CLI -- unix socket --> RPC
  MCPS -- unix socket --> RPC
  MCPH -- unix socket --> RPC
  AS -- spawns --> CH
  CH -- "wa-mcp --profile assistant" --> RPC
  CH -- stdio --> PERM
  PERM -- unix socket --> RPC
  NOT -- unix socket --> RPC
  WAS <--> WA(("WhatsApp"))
```

| Process           | Lifetime                                                                                                 | What it does                                                                                                                                     | How it reaches the daemon                                                                                    |
| ----------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `wa daemon`       | Long-lived; one per state directory (pid lock plus a health probe). Normally run by a macOS LaunchAgent. | Owns the WhatsApp session, store, policy, audit log, assistant runtime.                                                                          | Serves HTTP over `<state>/daemon.sock`.                                                                      |
| `wa`              | One command.                                                                                             | Parses arguments, calls the daemon, renders output. May start a detached daemon on first use (not when a LaunchAgent is installed but unloaded). | Unix socket, actor `cli`.                                                                                    |
| `wa-mcp` (stdio)  | Spawned by the MCP client.                                                                               | Exposes WhatsApp as MCP tools.                                                                                                                   | Unix socket, actor `mcp`.                                                                                    |
| `wa-mcp --http`   | Long-lived, optional.                                                                                    | Same tools over Streamable HTTP on `127.0.0.1` (default port 8765, path `/mcp`), bearer token by default.                                        | Unix socket, actor `mcp`.                                                                                    |
| `claude -p` child | One assistant run.                                                                                       | Reads and acts through MCP tools under a restricted launch profile.                                                                              | Via `wa-mcp --profile assistant` with a per-run token (actor `assistant`) and `wa-mcp --perm` for approvals. |
| `wa-mcp --notify` | Inside a delegated session.                                                                              | Lets a delegated session send the assistant a question or final report.                                                                          | Unix socket, actor `session`, token from the environment.                                                    |

Ports and sockets, in one place:

| Endpoint                | Where                                                                                                | Who may connect                                                         |
| ----------------------- | ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `<state>/daemon.sock`   | unix socket, mode 0600 in a 0700 directory                                                           | processes of your OS user                                               |
| MCP HTTP                | `127.0.0.1:8765` (configurable), `/mcp`                                                              | local processes holding the bearer token; Host and Origin are validated |
| owner channel           | `~/.owner-channel/owner-channel.sock` (or `OWNER_CHANNEL_SOCKET`)                                    | local provider programs ([OWNER-CHANNEL.md](OWNER-CHANNEL.md))          |
| credential vault bridge | a unix socket owned by a local credential-vault program (`AGENT_VAULT_SOCKET`), daemon is the client | the daemon only                                                         |
| group browser tools     | `127.0.0.1`, ephemeral port, per-run token                                                           | the model run of one group assistant request                            |

The daemon never listens on a network interface.

### Startup, shutdown and live changes

- `assistant.enabled` makes the daemon start the assistant runtime after the WhatsApp service; shutdown stops it first. All module routes are always registered and fail closed while their module is unbound, so `wa agent enable` can start the runtime without a daemon restart.
- A missing `claude`, `ffmpeg` or transcriber binary fails when first used, not at daemon start.
- Every candidate configuration (start, `SIGHUP`, `POST /admin/reload-config`, a policy update) is diffed against the last approved snapshot. Looser changes go through the [human gate](SECURITY-MODEL.md#human-approval-gate); a denial keeps the previous configuration. At boot a looser file never blocks the start: the daemon boots with the approved values and asks afterwards.

## Contracts in `src/core`

| File                                                | Contract                                                                                                                                                                                                                                                                |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `api.ts`                                            | `WaApi`: the single surface exposed to agents (connection, reads, low-risk actions, sending, drafts, group admin, policy and audit reads). `WA_API_METHODS` lists the method names used by the RPC transport. Implementations: `WaService`, `DaemonClient`, test fakes. |
| `driver.ts`                                         | `WaDriver`: the WhatsApp engine port. It knows nothing about policy, storage or MCP; it receives commands and emits `DriverEvent`s.                                                                                                                                     |
| `store.ts`                                          | `Store`: persistence port (chats, contacts, groups, messages with a monotonic `seq`, reactions, full-text search, raw payloads, drafts, audit, durable send counts).                                                                                                    |
| `types.ts`                                          | Domain types and `WaError` with the `ErrorCode` union: `NOT_CONNECTED`, `LOGGED_OUT`, `POLICY_DENIED`, `RATE_LIMITED`, `NOT_FOUND`, `AMBIGUOUS_CHAT`, `INVALID_INPUT`, `UNSUPPORTED`, `DRIVER_ERROR`, `INTERNAL`.                                                       |
| `agent-ports.ts`                                    | Ports of the assistant: runner, approvals, human gate, reply sender, memory, module descriptors.                                                                                                                                                                        |
| `untrusted.ts`, `log-redaction.ts`, `owner-text.ts` | Pure helpers that keep third-party text and secrets from leaking into prompts, logs and owner messages.                                                                                                                                                                 |
| `env.ts`                                            | The only file that reads `process.env`.                                                                                                                                                                                                                                 |

Every `chat` parameter accepts a full JID, a phone number in any common formatting, or a name. A name that matches several chats fails with `AMBIGUOUS_CHAT` and the candidates.

## Data flow of the main journeys

### 1. Read

```mermaid
sequenceDiagram
  participant A as Agent (MCP client)
  participant M as wa-mcp
  participant D as Daemon RPC
  participant S as WaService
  participant DB as Store (SQLite)
  A->>M: wa_list_messages(chat)
  M->>D: POST /rpc/listMessages (actor mcp)
  D->>S: validate input (zod), set actor context
  S->>DB: resolve chat, read messages
  S-->>D: messages
  D-->>M: { ok: true, data }
  M-->>A: text wrapped in untrusted markers + untrusted_* fields
```

The driver turns Baileys events into `DriverEvent`s; `WaService` persists chats, contacts, groups and messages (history-sync batches are flagged and do not count as "new"), wakes any pending `waitForMessages` long poll and notifies the assistant. Message text is stored as received and marked untrusted only at the MCP boundary. Reads are not audited.

### 2. Send with draft and confirmation

```mermaid
sequenceDiagram
  participant A as Agent
  participant S as WaService
  participant P as PolicyEngine
  participant H as Human
  participant W as WhatsApp
  A->>S: createDraft(chat, text)
  S->>P: mode >= draft, allow-list, media path
  S-->>A: draft id (expires in 15 min), preview
  H->>S: wa draft confirm (actor cli, human gate if on)
  S->>S: claim draft atomically (pending to confirmed)
  S->>P: re-check mode, allow-list, file, rate limits
  S->>S: audit row "pending"
  S->>S: random jitter, re-check mode and allow-list
  S->>W: driver send
  S->>S: persist sent message, audit row ok or error
```

The policy pipeline for any send runs in this order: mode check, allow-list (groups also need `allowGroups`), dry-run short-circuit, connection check, group confirmation card where applicable, durable rate limit and jitter, driver call, local persistence, audit finalisation. The audit row is written as `pending` before the driver call and aborts the send if it cannot be written. A direct send (`send` mode) follows the same pipeline without the draft step. Details of each gate are in [SECURITY-MODEL.md](SECURITY-MODEL.md#defense-layers).

### 3. Assistant: your message to its reply

```mermaid
sequenceDiagram
  participant You as You (own WhatsApp chat)
  participant D as Driver + WaService
  participant W as Inbox watcher
  participant Q as Queue and pipeline
  participant C as claude -p child
  participant AP as Approval service
  participant R as Reply sender
  You->>D: message to yourself
  D->>W: onInbound (after persistence)
  W->>W: loop guard (fromMe, own chat, ledger, prefix, forwarded, dup, age)
  W->>Q: slash commands and approval replies handled here, no model
  Q->>Q: limits, coalesce, transcribe voice, memory block
  Q->>C: spawn with run token and launch profile
  C->>D: wa_* tools as actor assistant
  C->>AP: non-read tool call via permission tool
  AP->>You: approval message with code (tier T2)
  You->>AP: yes CODE
  C-->>Q: final text
  Q->>R: redact, split, prefix
  R->>You: sendSelfText (fixed destination, audit assistant_reply)
```

1. **Ingest.** `WaService` persists the inbound message and notifies the assistant. The `agent_inbox` row is created atomically (a duplicate is ignored) and the cursor never moves back.
2. **Loop guard.** In order: only `fromMe`; only the self chat; the outbound ledger (the id of every message the daemon sends to the self chat is registered **before** the driver call, so the echo of a reply is recognised even if the prefix is stripped); the reply prefix; forwarded; duplicate; age.
3. **Commands first.** Slash commands and approval replies are handled without the model, also while paused.
4. **Queue and turn.** One run at a time; requests that arrive during a run coalesce into one later turn. Voice notes are downloaded, converted and transcribed. The prompt has a static persona and a dynamic turn (time, memory block, forwarded context, the owner's request).
5. **Limits.** Plan block, daily budget, runs per hour; consecutive failures trip a circuit breaker.
6. **Run.** The daemon issues a run token, builds the launch profile and an MCP config, spawns `claude -p` in its own process group and parses its stream. A conversation is resumed across turns and rotated after a number of turns, idle hours, `/new` or a persona change.
7. **Tool calls.** The daemon classifies every call into a tier. Reads (T0) are pre-approved; the rest reach the permission tool, which asks you in WhatsApp for T2. RPCs that return third-party text mark the run as tainted on the server side.
8. **Reply.** The final text is redacted, split, prefixed and sent to the self chat. Replies that cannot be delivered wait in memory for a short time and are retried when the connection returns.
9. **Failure.** A run that never started is repeated once; a run that failed midway is retried once in a fresh process and told which side-effecting tools already ran; if that fails you get one notice. Cancel, pause and shutdown are never retried.

#### The panel chat as a second way in (ADR 0005)

A request typed in the panel chat is a turn of the same pipeline. The web channel module stores the message and calls `ChatTurnPort.submit`, which the agent implements in `src/agent/channels/web-turn.ts`; the daemon hands the module that port through a late binding, so the module never imports the agent.

1. **Entry.** `submit` refuses what the chat can say no to (chat off, empty or oversized text, paused, usage limit, full queue) and otherwise enters a candidate with `source: "web"` through `ingest`: the same loop guard (only the duplicate and age checks apply, since there is no phone), commands, lone-code filter and queue as WhatsApp. A slash command also works while paused. The result is the turn id and how many turns are ahead (0 starts now, 1 means one is running). Sending the same message id again returns the same turn and never runs it twice.
2. **Turn context.** The screen subject and the pending items the owner pointed at go into the prompt as labeled blocks, and a quoted message goes through the same quote block as on WhatsApp (up to 20 quoted messages become one numbered `<quoted_messages>` block, each with its author and trust mark). A pending item whose title is not marked as verified is third-party text: the run is marked `unverified`.
3. **Events.** The pipeline tells the web adapter what happens to the turn (`queued`, `started`, `delta`, `tool`, `approval`, `gate`, `finished`, `failed`, `rotated`). A tool event carries a readable label from a structural map of tool names, never arguments or results. WhatsApp ignores the events it has no use for.
4. **Approvals.** The approval service stores a request of a chat run and shows it as a card with Approve and Reject buttons instead of sending the code. The button decides with the same checks as a typed code (deadline, run still active, once only); the decision never becomes text for the model. When no chat tab is open (or the tab stopped reporting for 90 s), or `assistant.webChannel.approvalFallbackSec` passes with no answer, the same card with the same code also goes to WhatsApp. The first answer wins and the other side shows how it ended. Wrong codes on that WhatsApp message count toward the same pause as today.
5. **Authenticator code.** A code request opened while a chat turn runs also appears as a card. The code typed there is handed to the same gate (its attempt limits and lockout apply), is never logged, stored or sent to the model, and its outcome reaches the module that asked exactly as a code typed on WhatsApp does.

### 4. Notification: a session or local tool tells you something

```mermaid
sequenceDiagram
  participant T as Local tool or delegated session
  participant CLI as wa notify
  participant D as Daemon (notify route)
  participant N as Notify service
  participant You as Your own chat
  T->>CLI: text on stdin
  CLI->>D: agentNotify (actor session or cli)
  D->>N: validate kind, size, rate limits
  N->>N: redact secrets, neutralise markup, label as untrusted
  N->>You: message with a header naming the sender
  N-->>CLI: accepted or reason
  CLI-->>T: exit code
```

The text is treated as untrusted data at every step. [INTEGRATIONS.md](INTEGRATIONS.md#notify-the-account-owner) is the contract for local tools.

### Reconnection

The driver classifies each disconnect and either reconnects with exponential backoff and jitter (1 s base, 60 s cap), restarts immediately (the server asked after pairing), reports `logged_out`, or **stops without reconnecting and without deleting the session** (connection replaced, multi-device mismatch, forbidden, repeated bad session, expired QR). Only an explicit logout deletes the session.

## Transport: daemon and clients

HTTP over a unix socket (`<state>/daemon.sock`, mode 0600). Plain `curl --unix-socket` can exercise it.

- `POST /rpc/<method>` with `{ "input": ... }` returns `{ "ok": true, "data": ... }` or `{ "ok": false, "error": { "code", "message", "details" } }`. Status mapping: 400 `INVALID_INPUT`, 403 `POLICY_DENIED`, 404 `NOT_FOUND`, 409 `AMBIGUOUS_CHAT`, 429 `RATE_LIMITED`, 503 `NOT_CONNECTED` or `LOGGED_OUT`, 500 otherwise.
- `GET /health` returns `{ ok, version, state, pid }`.
- Every request may carry `x-wa-actor: cli|mcp|assistant|session`; absent means `mcp`, the least privileged. `assistant` also needs `x-wa-run-token`, a per-run secret the daemon keeps only as a hash. `session` needs a notify token. `WaService` reads the actor through an `AsyncLocalStorage` context and uses it for the human-only gates and the audit `actor`.
- `POST /admin/shutdown` and `POST /admin/reload-config` (also `SIGHUP`) deny the `assistant` actor; looser configuration asks the human gate.
- Inputs are validated with zod at the daemon boundary. The same schemas (`src/service/schemas.ts`) become the MCP tools' input schemas, so each parameter has one definition.
- `waitForMessages` may hold a request for up to 55 seconds and is aborted when the client disconnects.

Clients never start WhatsApp themselves. The daemon enforces a single instance per state directory with an exclusive pid file (created atomically; stale-pid recovery is serialised by a `mkdir` lock) plus a health probe, and cleans up stale pid and socket files.

## Storage

The state directory is `$WA_AGENT_HOME`, or `~/.wa-agent` (mode 0700; the socket path must stay under about 100 characters).

```
<state>/
  auth/                   Baileys session credentials (0700 dir, 0600 files). Treat as a password.
  auth.sqlite             the session, encrypted, after `wa db auth encrypt` (auth/ is then empty)
  auth.plain-pre-cripto/  the plain session folder kept by that migration until you delete it
  db.sqlite               messages, chats, contacts, groups, drafts, audit (WAL mode)
  agent.sqlite            assistant store: inbox, runs, approvals, outbound ledger, memory, session index
  db-crypto.json          when the recovery key was confirmed as saved, and a public key fingerprint (never the key)
  media/                  downloaded media
  outbox/                 default policy.mediaRoots: files an agent is allowed to send
  config.json             policy and assistant configuration (0600)
  config.approved.json    last approved snapshot plus an integrity digest (human gate)
  backups/                db-<date>/, pre-encrypt-<date>/, pre-restore-<date>/, auth-sqlite-<date>/
  assistant/              workspace: cwd of assistant runs, the only place its file tools may write (0700)
  runtime/                per-run temporary files of the assistant runner (0700)
  PAUSE                   while this file exists the assistant is paused
  daemon.sock             unix socket (0600): the only authentication
  daemon.pid              pid lock
  daemon.log              pino log, rotated at 5 MiB to daemon.log.1 (0600)
  qr.png                  QR image written during login (0600)
  mcp-http.token          bearer token of `wa-mcp --http` (0600), created on first use
  launchd.out.log / launchd.err.log   LaunchAgent output, when installed
```

| Concern    | How it works                                                                                                                                                                                                              |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Schema     | Forward-only migrations with `PRAGMA user_version`; a database newer than the code is refused.                                                                                                                            |
| Search     | SQLite FTS5 with accent-insensitive tokenisation.                                                                                                                                                                         |
| Encryption | `db.sqlite`, `agent.sqlite` and the session can be SQLCipher 4 files. The key lives in the macOS Keychain; the open path decides by the file header and fails closed. See [ENCRYPTION-RUNBOOK.md](ENCRYPTION-RUNBOOK.md). |
| Drivers    | `SqlDatabase` in `src/core/sql.ts` is the synchronous subset the stores need. The default driver is `better-sqlite3-multiple-ciphers`; `WA_DB_DRIVER=node` selects `node:sqlite` for plain-text databases only.           |
| Audit      | Metadata only (action, chat JID, actor, outcome, detail), never message content.                                                                                                                                          |

## Extension points

Features beyond the WhatsApp core are **modules**. A module exports one descriptor and nothing else knows it by name:

```ts
interface AssistantModuleDescriptor {
  name: string;
  rpcRoutes: Record<string, ModuleRpcRoute>; // daemon RPC: { schema, actors, call }
  adminRoutes?: Record<string, ModuleAdminRoute>; // POST /admin/<name>, actor cli only
  mcpTools: readonly ModuleMcpTool[]; // MCP tools, with profiles and annotations
  cliCommands: readonly CliRegistrar[]; // (program, ctx) => void, registers `wa ...` commands
}
```

To add a feature:

1. Create `src/<module>/descriptor.ts` exporting the descriptor. Give **every** route an explicit `actors` list: `["cli"]` means human-only, `["assistant"]` means only the assistant's run child, and so on.
2. Add the module to `ASSISTANT_MODULES` in `src/modules.ts`. Modules that contribute only CLI commands are excluded from `DAEMON_MODULES`; the daemon-admin module is appended there because it has routes only.
3. Define each MCP tool with the route it calls (`rpcMethod`), its zod `inputSchema`, and the profiles it appears in (`full`, `readonly`, `assistant`).
4. If the service needs configuration or ports, bind it from the composition root (`src/daemon/assistant-parts.ts`) through a `bind...` function. An unbound route fails closed with `UNSUPPORTED` or `unavailable`; it never accepts silently.
5. Add the module's row to the dependency matrix in the boundaries test, and tier entries for its tools in `src/agent/approvals/tiers.ts` (a test fails when a registered tool has no explicit tier).

The CLI, the MCP server and the tests all iterate the same list, so a new module appears in all three without editing them. Module routes live in a second route table next to `WaApi`, which keeps `WaApi` a pure WhatsApp contract.

Other seams for replacement: `WaDriver` (swap the WhatsApp engine), `Store` (swap persistence), the audio and TTS ports (swap engines), the runner and backends (swap how the model is invoked), and the approval and human-gate ports.

## Packages and the rule between them

The repository is a pnpm workspace with three packages. The assistant is the root package. The optional subjects panel lives in `packages/panel` and the formats the two share live in `packages/contracts` (`@wa-agent/contracts`, internal, not published).

```mermaid
flowchart LR
  A["assistant (root)<br/>daemon, wa, wa-mcp"]
  P["panel (packages/panel)<br/>server, web UI, MongoDB"]
  C["@wa-agent/contracts<br/>schemas and types, imports only zod"]
  A -- imports --> C
  P -- imports --> C
  P -. "daemon socket, at runtime" .-> A
```

They stay two programs on purpose: a panel failure must not stop the WhatsApp session, and the assistant must not carry a web server, a React interface or a MongoDB driver. Living in one repository changes where the code is stored, not how it runs. The rule that keeps the packages apart is a test, `tests/architecture/packages.test.ts`:

| Package                              | May import                                                 | Never                                                                                         |
| ------------------------------------ | ---------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| assistant (`src/`)                   | `@wa-agent/contracts`, its own modules, dependencies       | the panel, by path or by package name                                                         |
| panel (`src/`, `web/src/`, `tests/`) | itself, declared dependencies, Node, `@wa-agent/contracts` | `src/` of the assistant, by relative path or as `wa-agent-assistant`                          |
| contracts (`src/`)                   | `zod`, its own files                                       | Node builtins, any other package, the other two packages; and `package.json` lists only `zod` |

A folder under `packages/` with no row in the test's table fails it, and the number of folders is capped. Each check runs over a temporary tree that carries the violation, so a rule that stops matching shows up as a failing test. Documented exceptions work as in the layer matrix: listed one by one with a reason, with a ceiling, and an unused one fails the test. The ceiling is zero today.

The default installation of the assistant (`pnpm install --frozen-lockfile --filter "wa-agent-assistant..."`) installs the assistant and the contract only; `tests/install/default-install-closure.test.ts` checks that against the lockfile.

## How the boundaries are enforced

| Check                   | Command                                                 | What it guarantees                                                                                                                                                                            |
| ----------------------- | ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Layer matrix            | `pnpm vitest run tests/architecture/boundaries.test.ts` | Scans every relative import in `src/`. Each cross-module import must be allowed by the matrix or listed as a documented exception.                                                            |
| No stale exceptions     | same test                                               | An exception that no longer matches an import fails the test, so the list cannot rot.                                                                                                         |
| Exception ceiling       | same test                                               | The number of exceptions has a fixed maximum, and each needs a real reason (a sentence, not a label). The path is to reduce exceptions, not add.                                              |
| Inner layers stay inner | same test                                               | `core`, `policy`, `store`, `driver`, `audio` and `tts` never import an outer layer.                                                                                                           |
| Environment access      | `tests/architecture/env-access.test.ts`                 | Only `src/core/env.ts` reads `process.env`; no production branch depends on the test runner.                                                                                                  |
| Rule between packages   | `pnpm vitest run tests/architecture/packages.test.ts`   | The assistant never imports the panel; the panel never imports the assistant; the contract imports only `zod`. See [Packages and the rule between them](#packages-and-the-rule-between-them). |
| Import cycles           | `pnpm cycles` (madge)                                   | No circular imports in `src/` and in each package.                                                                                                                                            |
| Types and style         | `pnpm typecheck`, `pnpm lint`                           | Strict TypeScript, Biome lint, format and import order.                                                                                                                                       |

`pnpm check` runs lint, typecheck, cycles and the whole test suite. Tests never connect to WhatsApp: they use fakes (`tests/helpers/fake-driver.ts`, `fake-api.ts`) and temporary directories. Relative imports use the `.js` suffix (NodeNext ESM); Node 24 or newer, TypeScript strict.

## Design decisions

| Decision                                                               | Why                                                                                                                                                                                                                                                                                                                                           | Consequence                                                                                                                                                                                                                           |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Baileys as the WhatsApp engine**, behind the `WaDriver` port.        | The requirement is a long-running, headless, multi-device session in TypeScript. whatsapp-web.js drives a real Chromium (heavy, fragile when the web client changes); whatsmeow is mature but adds a second language and a bridge process. Baileys speaks the protocol over WebSocket with no browser and supports QR and pairing-code login. | It is reverse-engineered and community-maintained, and the pinned version is a release candidate. The port exists so the engine can be replaced without touching the service, MCP or CLI. Account-ban risk cannot be eliminated.      |
| **One daemon plus thin clients.**                                      | A WhatsApp session must have exactly one owner. Reconnect state, long polls and rate-limit accounting need a long-lived process; per-invocation processes would each open the session, trigger connection-replaced conflicts and lose the new-message cursor.                                                                                 | The MCP server, CLI and scripts share one session and one policy. There is a process to supervise (a LaunchAgent on macOS).                                                                                                           |
| **Unix socket, file permissions as authentication.**                   | No port to scan and no token to leak; a 0700 directory and a 0600 socket restrict access to your OS user, the same boundary that protects `auth/`. HTTP over the socket keeps the RPC debuggable with `curl`.                                                                                                                                 | It separates you from other OS users, not an MCP-only agent from another process of the same user: the `x-wa-actor` header is a label. The [human gate](SECURITY-MODEL.md#human-approval-gate) stands in front of owner-only actions. |
| **A single `WaApi` contract with three implementations.**              | The CLI and MCP server become mechanical adapters; behaviour is tested once in the service.                                                                                                                                                                                                                                                   | Adding a capability means touching the contract, the schema, the service, and the adapters.                                                                                                                                           |
| **Policy lives outside the agent's reach.**                            | An agent that can change its own limits has no limits. `config.json` is written only by you; no MCP tool changes it; a looser configuration is confirmed by an authenticator code before it takes effect.                                                                                                                                     | Changing policy is a deliberate human step (`wa policy set`, editing the file).                                                                                                                                                       |
| **Fail closed and explain.**                                           | Agents behave better when told exactly what to change than when guessing around a block. Every denial names the exact configuration key; an empty allow-list denies everything; wildcards are rejected at parse time; unknown config keys are errors. Forbidden tools stay listed so agents can tell you what to change.                      | More explicit configuration up front.                                                                                                                                                                                                 |
| **Draft flow separates preparation from sending.**                     | Letting an agent send directly is the riskiest capability. A draft is validated like a send, expires after 15 minutes, can be listed and discarded, and is re-validated on confirmation.                                                                                                                                                      | Confirmation is a separate call so a client or a human can sit in front of it. The guarantee is as strong as the approval step in your MCP client.                                                                                    |
| **SQLite with a swappable driver; encryption at rest with SQLCipher.** | A built-in synchronous SQLite was chosen first (no native addon) but cannot encrypt. Moving to `better-sqlite3-multiple-ciphers` behind the `SqlDatabase` interface keeps the same synchronous subset.                                                                                                                                        | One native dependency to follow across Node releases (N-API keeps it independent of the Node ABI). `node:sqlite` still satisfies the interface for plain-text databases.                                                              |
| **Self-chat as the assistant's channel.**                              | The one chat only you can write to is a natural command line that needs no new server or port, and the daemon already has the session.                                                                                                                                                                                                        | Loop risk (the assistant's replies come back as events), solved by an outbound ledger written before each send, a prefix and id checks. Your phone and linked devices all see the conversation.                                       |
| **`claude -p` instead of a model API client.**                         | It reuses your Claude Code login and its tool-permission machinery, so the daemon implements a judge (tiers, approvals, taint) instead of a model client.                                                                                                                                                                                     | A dependency on the CLI's flags and stream format, and usage billed to your subscription limits.                                                                                                                                      |
| **The daemon decides, the model does not.**                            | A model can be misled by anything it reads. Tiers, taint, approvals, and every lock use structural facts (where a message came from, ids, deadlines, codes), never a reading of natural-language words.                                                                                                                                       | A misled model can still mislead you; the approval summary built by the daemon from the real tool input is the thing to read.                                                                                                         |
| **Modules registered from one list.**                                  | Adding a feature must not require editing the CLI, the MCP server and the daemon separately, and no layer should know a module by name.                                                                                                                                                                                                       | The descriptor is the contract; unbound modules fail closed.                                                                                                                                                                          |
| **Layering enforced by a test, not by convention.**                    | Conventions erode. A scan of real imports, with exceptions listed and capped, turns the architecture into something CI can refuse.                                                                                                                                                                                                            | Every cross-module import needs a stated reason.                                                                                                                                                                                      |
