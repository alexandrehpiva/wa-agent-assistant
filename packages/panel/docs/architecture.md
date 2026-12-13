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
 |  organize/    step executor, rules S-xx, locks, history, reads (compare...)   |
 |  actions/     owner and agent use cases (resolve, ask, post event, views,      |
 |               folders, organization steps)                                     |
 |  http/        Fastify: auth, /api routes, SSE stream, view frames, web assets  |
 |  store/       Mongo repositories (Repositories port)                           |
 |  contracts/   domain types, ports, API schemas, change bus                     |
 +--------------------------------------------------------------------------------+
                 |                                   ^
                 v                                   | HTTP + SSE (cookie)
           MongoDB (compose `wa-agent-panel`)    web/ (React + Vite, built into dist/web)
```

## Modules and allowed imports

| Module       | Role                                                                                                                                      | May import                               |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `contracts`  | Domain types, zod schemas, ports (and the errors of the daemon port), API contract, in-process change bus                                 | nothing inside `src`                     |
| `config`     | State directory, `config.json`, tokens, environment (the only reader of `process.env`)                                                    | `contracts`                              |
| `daemon`     | `DaemonPort` over HTTP on the daemon's unix socket                                                                                        | `contracts`                              |
| `classifier` | `ClassifierPort` running the model CLI without tools                                                                                      | `contracts`                              |
| `ingest`     | Follows the self chat, batches, classifies, applies results to the repositories                                                           | `contracts`                              |
| `store`      | MongoDB implementation of `Repositories` and of the organization store (transactions)                                                     | `contracts`                              |
| `organize`   | Organization engine: the 13 step handlers, the executor, rules S-01 to S-17, hourly limit, history rows, reads (detail, compare, similar) | `contracts`                              |
| `actions`    | Use cases shared by the HTTP layer                                                                                                        | `contracts`, `organize`                  |
| `http`       | Fastify server, auth, routes, SSE, static web assets                                                                                      | `contracts`, `actions`                   |
| `cli`        | `wa-panel` commands                                                                                                                       | `contracts`, `config`, `main`            |
| `main`       | Composition root: builds the real implementations and wires them                                                                          | everything                               |
| `web/`       | Browser UI                                                                                                                                | `src/contracts` (types and schemas only) |

`tests/architecture/boundaries.test.ts` enforces the table; `pnpm cycles` forbids import cycles.

## Data flow

1. The follower long-polls `waitForMessages` for the self chat and keeps a batch until it is full or the debounce expires.
2. The classifier receives the batch, the open subjects (with sessions), the open and recently finished pending items, the latest events of the subjects involved and the assistant's topics, and returns structured output (`classifierOutputSchema`).
3. `ingest` validates it structurally and applies it: creates subjects, inserts events (idempotent per message id), closes, reopens and retitles pending items, updates statuses and `lastActivityAt`, then saves the cursor and publishes changes on the bus.
   Between batches `ingest` also runs a review of the open pending items (interval and idle triggers, ADR 0003).
4. The HTTP layer serves the UI and the API; the SSE stream forwards bus changes; the UI refetches what changed.
5. Duty measurement (assistant ADR 0007): when a batch holds the assistant's reply to a turn and the classifier resolves or opens a pending item or changes a status, `ingest/corrections.ts` records it in `classifier_corrections` with the batch window (no text). `GET /api/health/duty` (owner only) joins those records with the turns the assistant reports through `agentTurnStats` and returns one entry per week; without the assistant the weeks come with the corrections and no turns.
6. Message bodies are never stored: `GET /api/events/:id/message` asks the daemon for the message and its neighbours.

## Organization engine (panel v2)

The behaviour is in [specs/panel-v2-organization.md](specs/panel-v2-organization.md); the decisions in [adr/0006-groups-and-reversible-organization.md](adr/0006-groups-and-reversible-organization.md). The server enforces structural rules and never judges whether two subjects are the same.

- **Ports** (`contracts/organize.ts`): `OrganizeData` (groups, subjects, events, changes, `newId`) and `OrganizeStore`. `store.read` is `OrganizeData` without a transaction; `store.transaction(work)` hands `work` the same set bound to one MongoDB transaction (the compose service is a single-node replica set); `store.preview(work)` does the same and aborts the transaction afterwards, returning what `work` computed.
- **Executor** (`organize/executor.ts`): `executeStep(data, env, request)` runs ONE step against `data` and returns `{ changes, effect, touched }`; `runSteps` runs a list in order in the same transaction. `StepEnv` carries the actor, the reason, the batch id and the proposal id. The 13 steps, plus the owner-only `subject_lock`, `group_lock` and `group_reactivate`, are the handlers in `organize/steps/` (one file per step). A step validates everything before it writes, so a refusal leaves the data untouched.
- **Rules**: actor permissions (`permissions.ts`, spec section 2), reason (S-02, in the executor), locks (S-06) and versions (S-07) (`guards.ts`), the rules of each step in its handler (S-03 to S-05, S-12 to S-15), the hourly limit (S-09, `rate-limit.ts`, counted from the `changes` collection, read through `OrganizeLimits.organizeStepsPerHour`), counts recomputed by the store after each step (S-10), tombstone following (S-17, `redirects.ts`).
- **Single step and PATCH**: `organize/run.ts` runs one step in its own transaction after the limit check; `actions/subject-patch.ts` runs the owner's multi-field patch as one batch (one `batchId`, all or nothing); `actions/agent.ts` writes the changes of `wa_panel_post` in the same transaction as the note, with no reason, so they do not count for the limit.
- **Extension points for the batch, undo and proposals** (slice S1b): the batch calls `executeStep` once per step inside one `transaction` (after `assertWithinHourlyLimit(data, actor, stepCount, limit, now)`), resolves `{ ref }` ids before each call from the `createdId` of earlier outcomes, and in a dry run uses `store.preview` and renders created ids as `preview:<as>`; an undo writes its `undo` rows with `changeOf` and `data.changes.markUndone`, through the same transaction. `actions/notices.ts` publishes the bus notices after the commit.

Import rules: `organize` imports only `contracts` (the tables of the ports); `store` implements the ports and never imports `organize`; `actions` composes `organize` with the store it is given; `main` wires the two.

## Storage (MongoDB database `wa_panel`)

| Collection               | Content                                                                                                                            | Main indexes                                                                                                             |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `subjects`               | `Subject`                                                                                                                          | `{ state: 1, lastActivityAt: -1 }`                                                                                       |
| `events`                 | `PanelEvent`                                                                                                                       | `{ subjectId: 1, at: -1 }`, `{ "pending.status": 1, at: -1 }`, unique sparse `{ "source.messageId": 1 }`                 |
| `views`                  | `View`                                                                                                                             | `{ subjectId: 1, updatedAt: -1 }`                                                                                        |
| `outgoing`               | `Outgoing`                                                                                                                         | `{ createdAt: -1 }`                                                                                                      |
| `groups`                 | `Group` (folders)                                                                                                                  | `{ state: 1, order: 1, createdAt: 1 }`                                                                                   |
| `changes`                | `Change` (organization history)                                                                                                    | `{ at: -1 }`, `{ subjectIds: 1, at: -1 }`, `{ groupIds: 1, at: -1 }`, `{ batchId: 1 }` (strings), `{ actor: 1, at: -1 }` |
| `ingest_state`           | single document `_id: "self_chat"`                                                                                                 |                                                                                                                          |
| `settings`               | single document `_id: "panel"`: `version` and the panel keys that differ from their default                                        | none beyond `_id`                                                                                                        |
| `settings_changes`       | one row per change to a panel setting or to the assistant's configuration: `at`, `scope`, `key`, `from`, `to`, `confirmedWithCode` | `{ at: -1 }`, `{ scope: 1, at: -1 }`                                                                                     |
| `classifier_corrections` | `ClassifierCorrection`                                                                                                             | `{ "turnWindow.to": 1 }`                                                                                                 |

## Settings

The Settings area (`/api/settings*`, owner only) shows and adjusts two kinds of values. The assistant's limits live in the assistant: the panel reads them with `assistantConfigGet`, sends a change with `assistantConfigPropose` and, for what loosens a limit, the authenticator code with `assistantConfigConfirm`, always as the command-line actor. The assistant alone decides what loosens a limit and keeps the gate; the panel only forwards, translates the refusals (`gate_denied` with `details.attemptsLeft`, `confirmation_expired`, `rate_limited`, `version_conflict`) and writes the history. The code passes through one request body to the assistant and is never stored, logged, put in an error or returned.

The panel's own keys (`panel.organizeStepsPerHour`, `panel.undoToastSeconds`) live in the `settings` collection with a version that writes check (`SettingsRepository.apply` replaces the document only while the stored version is the one read). `SettingsRepository` also implements `PanelSettingsReader`, the port the engine reads (`organizeStepsPerHour()`); a key that was never saved reads as the registry default. What each key is (range, unit, when it applies, direction rule) comes from `SETTINGS_REGISTRY` in `@wa-agent/contracts`; the screen shows only the keys the registry has.

## Remote access

The server listens on 127.0.0.1 only. Access from the owner's other devices goes through `tailscale serve`, which terminates HTTPS and proxies to that address. `config.remoteHosts` adds those exact addresses to the Host and Origin checks (`http/guards.ts`), `http/tailnet-login.ts` (sign-in by the Tailscale identity header, only on a remote Host by HTTPS), and `http/once-link.ts` signs the one-time sign-in links that `wa-panel open --print --once` prints. See [ADR 0005](adr/0005-tailnet-access-through-tailscale-serve.md).

## State directory

`$WA_PANEL_HOME` or `~/.wa-agent-panel` (0700): `config.json`, `owner.token`, `agent.json` (URL and agent token for the assistant adapter), `mongo.env` (compose credentials), `logs/`. Files with secrets are 0600.
