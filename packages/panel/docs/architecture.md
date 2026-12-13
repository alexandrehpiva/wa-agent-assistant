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

| Module       | Role                                                                                   | May import                               |
| ------------ | -------------------------------------------------------------------------------------- | ---------------------------------------- |
| `contracts`  | Domain types, zod schemas, ports, API contract, in-process change bus                  | nothing inside `src`                     |
| `config`     | State directory, `config.json`, tokens, environment (the only reader of `process.env`) | `contracts`                              |
| `daemon`     | `DaemonPort` over HTTP on the daemon's unix socket                                     | `contracts`                              |
| `classifier` | `ClassifierPort` running the model CLI without tools                                   | `contracts`                              |
| `ingest`     | Follows the self chat, batches, classifies, applies results to the repositories        | `contracts`                              |
| `store`      | MongoDB implementation of `Repositories`, indexes                                      | `contracts`                              |
| `actions`    | Use cases shared by the HTTP layer                                                     | `contracts`                              |
| `http`       | Fastify server, auth, routes, SSE, static web assets                                   | `contracts`, `actions`                   |
| `cli`        | `wa-panel` commands                                                                    | `contracts`, `config`, `main`            |
| `main`       | Composition root: builds the real implementations and wires them                       | everything                               |
| `web/`       | Browser UI                                                                             | `src/contracts` (types and schemas only) |

`tests/architecture/boundaries.test.ts` enforces the table; `pnpm cycles` forbids import cycles.

## Data flow

1. The follower long-polls `waitForMessages` for the self chat and keeps a batch until it is full or the debounce expires.
2. The classifier receives the batch, the open subjects (with sessions), the open and recently finished pending items, the latest events of the subjects involved and the assistant's topics, and returns structured output (`classifierOutputSchema`).
3. `ingest` validates it structurally and applies it: creates subjects, inserts events (idempotent per message id), closes, reopens and retitles pending items, updates statuses and `lastActivityAt`, then saves the cursor and publishes changes on the bus.
   Between batches `ingest` also runs a review of the open pending items (interval and idle triggers, ADR 0003).
4. The HTTP layer serves the UI and the API; the SSE stream forwards bus changes; the UI refetches what changed.
5. Duty measurement (assistant ADR 0007): when a batch holds the assistant's reply to a turn and the classifier resolves or opens a pending item or changes a status, `ingest/corrections.ts` records it in `classifier_corrections` with the batch window (no text). `GET /api/health/duty` (owner only) joins those records with the turns the assistant reports through `agentTurnStats` and returns one entry per week; without the assistant the weeks come with the corrections and no turns.
6. Message bodies are never stored: `GET /api/events/:id/message` asks the daemon for the message and its neighbours.

## Storage (MongoDB database `wa_panel`)

| Collection               | Content                            | Main indexes                                                                                             |
| ------------------------ | ---------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `subjects`               | `Subject`                          | `{ state: 1, lastActivityAt: -1 }`                                                                       |
| `events`                 | `PanelEvent`                       | `{ subjectId: 1, at: -1 }`, `{ "pending.status": 1, at: -1 }`, unique sparse `{ "source.messageId": 1 }` |
| `views`                  | `View`                             | `{ subjectId: 1, updatedAt: -1 }`                                                                        |
| `outgoing`               | `Outgoing`                         | `{ createdAt: -1 }`                                                                                      |
| `ingest_state`           | single document `_id: "self_chat"` |                                                                                                          |
| `classifier_corrections` | `ClassifierCorrection`             | `{ "turnWindow.to": 1 }`                                                                                 |

## Remote access

The server listens on 127.0.0.1 only. Access from the owner's other devices goes through `tailscale serve`, which terminates HTTPS and proxies to that address. `config.remoteHosts` adds those exact addresses to the Host and Origin checks (`http/guards.ts`), `http/tailnet-login.ts` (sign-in by the Tailscale identity header, only on a remote Host by HTTPS), and `http/once-link.ts` signs the one-time sign-in links that `wa-panel open --print --once` prints. See [ADR 0005](adr/0005-tailnet-access-through-tailscale-serve.md).

## State directory

`$WA_PANEL_HOME` or `~/.wa-agent-panel` (0700): `config.json`, `owner.token`, `agent.json` (URL and agent token for the assistant adapter), `mongo.env` (compose credentials), `logs/`. Files with secrets are 0600.
