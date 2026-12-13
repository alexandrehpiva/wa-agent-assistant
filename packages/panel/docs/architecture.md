# Architecture

The panel is a local web application that organises the traffic of the owner's self chat with the WhatsApp assistant into subjects. It runs as one Node process (`wa-panel serve`) next to a MongoDB container, and talks to the assistant's daemon only through the daemon's unix socket. Decisions are in [adr/](adr/); behaviour is in [specs/subjects-panel.md](specs/subjects-panel.md).

```
 WhatsApp <-> assistant daemon (other repository)
                 |  unix socket RPC (actor cli)
                 v
 +------------------- wa-panel serve (one process, 127.0.0.1) -------------------+
 |  daemon/      DaemonPort over the socket                                       |
 |  ingest/      follower + batches -> classifier/ -> apply to repositories       |
 |  classifier/  ClassifierPort: `claude -p` without tools, JSON Schema output    |
 |  actions/     owner and agent use cases (resolve, ask, post event, views)      |
 |  http/        Fastify: auth, /api routes, SSE stream, view frames, web assets  |
 |  store/       Mongo repositories (Repositories port)                           |
 |  contracts/   domain types, ports, API schemas, change bus                     |
 +--------------------------------------------------------------------------------+
                 |                                   ^
                 v                                   | HTTP + SSE (cookie)
           MongoDB (compose `wa-agent-panel`)    web/ (React + Vite, built into dist/web)
```

## Modules and allowed imports

| Module       | Role                                                                                                      | May import                               |
| ------------ | --------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `contracts`  | Domain types, zod schemas, ports (and the errors of the daemon port), API contract, in-process change bus | nothing inside `src`                     |
| `config`     | State directory, `config.json`, tokens, environment (the only reader of `process.env`)                    | `contracts`                              |
| `daemon`     | `DaemonPort` over HTTP on the daemon's unix socket                                                        | `contracts`                              |
| `classifier` | `ClassifierPort` running the model CLI without tools                                                      | `contracts`                              |
| `ingest`     | Follows the self chat, batches, classifies, applies results to the repositories                           | `contracts`                              |
| `store`      | MongoDB implementation of `Repositories`, indexes                                                         | `contracts`                              |
| `actions`    | Use cases shared by the HTTP layer                                                                        | `contracts`                              |
| `http`       | Fastify server, auth, routes, SSE, static web assets                                                      | `contracts`, `actions`                   |
| `cli`        | `wa-panel` commands                                                                                       | `contracts`, `config`, `main`            |
| `main`       | Composition root: builds the real implementations and wires them                                          | everything                               |
| `web/`       | Browser UI                                                                                                | `src/contracts` (types and schemas only) |

`tests/architecture/boundaries.test.ts` enforces the table; `pnpm cycles` forbids import cycles.

## Data flow

1. The follower long-polls `waitForMessages` for the self chat and keeps a batch until it is full or the debounce expires.
2. The classifier receives the batch, the open subjects (with sessions), the open and recently finished pending items, the latest events of the subjects involved and the assistant's topics, and returns structured output (`classifierOutputSchema`).
3. `ingest` validates it structurally and applies it: creates subjects, inserts events (idempotent per message id), closes, reopens and retitles pending items, updates statuses and `lastActivityAt`, then saves the cursor and publishes changes on the bus.
   Between batches `ingest` also runs a review of the open pending items (interval and idle triggers, ADR 0003).
4. The HTTP layer serves the UI and the API; the SSE stream forwards bus changes; the UI refetches what changed.
5. Message bodies are never stored: `GET /api/events/:id/message` asks the daemon for the message and its neighbours.

## Storage (MongoDB database `wa_panel`)

| Collection         | Content                                                                                                                            | Main indexes                                                                                             |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `subjects`         | `Subject`                                                                                                                          | `{ state: 1, lastActivityAt: -1 }`                                                                       |
| `events`           | `PanelEvent`                                                                                                                       | `{ subjectId: 1, at: -1 }`, `{ "pending.status": 1, at: -1 }`, unique sparse `{ "source.messageId": 1 }` |
| `views`            | `View`                                                                                                                             | `{ subjectId: 1, updatedAt: -1 }`                                                                        |
| `outgoing`         | `Outgoing`                                                                                                                         | `{ createdAt: -1 }`                                                                                      |
| `ingest_state`     | single document `_id: "self_chat"`                                                                                                 |                                                                                                          |
| `settings`         | single document `_id: "panel"`: `version` and the panel keys that differ from their default                                        | none beyond `_id`                                                                                        |
| `settings_changes` | one row per change to a panel setting or to the assistant's configuration: `at`, `scope`, `key`, `from`, `to`, `confirmedWithCode` | `{ at: -1 }`, `{ scope: 1, at: -1 }`                                                                     |

## Settings

The Settings area (`/api/settings*`, owner only) shows and adjusts two kinds of values. The assistant's limits live in the assistant: the panel reads them with `assistantConfigGet`, sends a change with `assistantConfigPropose` and, for what loosens a limit, the authenticator code with `assistantConfigConfirm`, always as the command-line actor. The assistant alone decides what loosens a limit and keeps the gate; the panel only forwards, translates the refusals (`gate_denied` with `details.attemptsLeft`, `confirmation_expired`, `rate_limited`, `version_conflict`) and writes the history. The code passes through one request body to the assistant and is never stored, logged, put in an error or returned.

The panel's own keys (`panel.organizeStepsPerHour`, `panel.undoToastSeconds`) live in the `settings` collection with a version that writes check (`SettingsRepository.apply` replaces the document only while the stored version is the one read). `SettingsRepository` also implements `PanelSettingsReader`, the port the engine reads (`organizeStepsPerHour()`); a key that was never saved reads as the registry default. What each key is (range, unit, when it applies, direction rule) comes from `SETTINGS_REGISTRY` in `@wa-agent/contracts`; the screen shows only the keys the registry has.

## Remote access

The server listens on 127.0.0.1 only. Access from the owner's other devices goes through `tailscale serve`, which terminates HTTPS and proxies to that address. `config.remoteHosts` adds those exact addresses to the Host and Origin checks (`http/guards.ts`), `http/tailnet-login.ts` (sign-in by the Tailscale identity header, only on a remote Host by HTTPS), and `http/once-link.ts` signs the one-time sign-in links that `wa-panel open --print --once` prints. See [ADR 0005](adr/0005-tailnet-access-through-tailscale-serve.md).

## State directory

`$WA_PANEL_HOME` or `~/.wa-agent-panel` (0700): `config.json`, `owner.token`, `agent.json` (URL and agent token for the assistant adapter), `mongo.env` (compose credentials), `logs/`. Files with secrets are 0600.
