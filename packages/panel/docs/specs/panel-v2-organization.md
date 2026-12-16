# Spec: panel v2, organization (phases 1 and 2)

Status: planned. Nothing in this document is implemented yet; each section says what the implementation must do, and the acceptance criteria say how it is verified.

Related: [ADR 0006](../adr/0006-groups-and-reversible-organization.md), the repository ADRs [0004](../../../../docs/adr/0004-monorepo-panel-and-contracts.md) and [0007](../../../../docs/adr/0007-panel-duty-instructions.md), the earlier [subjects panel spec](subjects-panel.md) and the chat spec [panel-v2-chat.md](panel-v2-chat.md).

## Objective

1. Let the owner and the assistant organize subjects into optional folders (`group` in code), and move, rename, edit and merge subjects, with every change recorded with its author and reversible.
2. Make "keep the panel current" a standing duty of the assistant, present in every turn and in every entry point, and measured.
3. Give the owner a Settings area to adjust the assistant limits and the parameters introduced by panel v2, without editing files, with the existing rule that loosening a limit needs the authenticator code.

## Scope

In: folders, subject and event organization, change history, batches with preview, undo, proposals, locks, the 21 new assistant tools, the screen for all of it, the duty instructions and their measurement, the Settings area.

Out: deleting subjects, folders or events; nested folders; conversations per subject; the chat (see [panel-v2-chat.md](panel-v2-chat.md)); a dedicated panel actor with smaller permissions.

## Vocabulary

- Folder: the level above a subject, optional, one level. Screen word "Pasta" (single text catalog); `group` in code, routes and contracts.
- Subject: as today. New state values `merged` (tombstone) and `archived`.
- Tombstone: a subject in state `merged` with `mergedInto` pointing at a live subject. It has no events and no pending items.
- Step: one write operation. Batch: up to 50 steps applied all-or-nothing. Proposal: a stored batch that changes nothing until the owner applies it.
- Actor: `owner`, `assistant`, `session`, `classifier`.

## 1. Data model

All shapes live in `@wa-agent/contracts` (`panel/domain.ts`, `panel/api.ts`, `panel/tools.ts`) and are validated with zod on both sides. Limits are in `PANEL_LIMITS`.

### 1.1 Folder (collection `groups`)

| Field                    | Type           | Rule                                                                                                      |
| ------------------------ | -------------- | --------------------------------------------------------------------------------------------------------- |
| `id`                     | string         | generated                                                                                                 |
| `title`                  | string         | 1 to 80                                                                                                   |
| `description`            | string or null | up to 600                                                                                                 |
| `color`                  | enum           | one of `slate`, `blue`, `teal`, `green`, `amber`, `orange`, `red`, `purple`; default `slate`              |
| `order`                  | integer        | 0 to 1,000,000; lists sort by `order`, then creation time; a new folder gets the highest `order` plus 100 |
| `state`                  | enum           | `active` or `archived`                                                                                    |
| `locked`                 | boolean        | owner only                                                                                                |
| `createdBy`              | actor          |                                                                                                           |
| `createdAt`, `updatedAt` | epoch ms       |                                                                                                           |
| `version`                | integer        | starts at 1; +1 on every write to the folder                                                              |

### 1.2 Subject (additions)

| Field         | Type           | Rule                                                                                                                                                                                                          |
| ------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `groupId`     | string or null | null means outside any folder; must reference an active folder                                                                                                                                                |
| `locked`      | boolean        | owner only                                                                                                                                                                                                    |
| `description` | string or null | up to 600                                                                                                                                                                                                     |
| `state`       | enum           | `open`, `closed`, `merged`, `archived`                                                                                                                                                                        |
| `mergedInto`  | string or null | set only when `state` is `merged`                                                                                                                                                                             |
| `version`     | integer        | starts at 1; +1 on every write that changes a stored field of the subject or the membership of its events (including recalculated counts), except the plain refresh of `lastActivityAt` caused by a new event |

`archived` is reached only by undoing `subject_create` (section 6). Archived and merged subjects are hidden from default lists.

### 1.3 Event (additions)

`movedFrom`: string or null, the subject the event was in before its latest move by an organization step. Undo never reads it; it restores from the change record.

### 1.4 Change (collection `changes`)

| Field                    | Type                                            | Meaning                                                                                                                                                                                                                                                                           |
| ------------------------ | ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                     | string                                          |                                                                                                                                                                                                                                                                                   |
| `op`                     | enum                                            | `group_create`, `group_edit`, `group_archive`, `subject_create`, `subject_rename`, `subject_edit`, `subject_move`, `subject_state`, `events_move`, `pending_rename`, `pending_resolve`, `pending_reopen`, `session_link`, `session_unlink`, `subject_redirect`, `repoint`, `undo` |
| `actor`                  | enum                                            | `owner`, `assistant`, `session`, `classifier`                                                                                                                                                                                                                                     |
| `reason`                 | string or null                                  | up to 200; required for `assistant` and `session`, optional for `owner`, null for `classifier`                                                                                                                                                                                    |
| `target`                 | `{ kind: "group" or "subject" or "event", id }` | for `events_move` the target is the destination subject (`id: "none"` when the destination is no subject)                                                                                                                                                                         |
| `fields`                 | string[]                                        | names of the fields touched; used by the undo dependency rule (section 6)                                                                                                                                                                                                         |
| `before`, `after`        | object                                          | only the fields changed. For `events_move`: `before.moved` is a list of `{ eventId, subjectId, movedFrom }`                                                                                                                                                                       |
| `subjectIds`, `groupIds` | string[]                                        | every subject and folder the change touched, for filtering                                                                                                                                                                                                                        |
| `affectedEventIds`       | string[]                                        | up to 500, with `affectedEventCount`                                                                                                                                                                                                                                              |
| `batchId`                | string or null                                  | shared by the steps of one batch                                                                                                                                                                                                                                                  |
| `causedBy`               | string or null                                  | id of the change that forced this one (`repoint`)                                                                                                                                                                                                                                 |
| `undoOf`, `undoneBy`     | string or null                                  |                                                                                                                                                                                                                                                                                   |
| `proposalId`             | string or null                                  | set when the change came from applying a proposal                                                                                                                                                                                                                                 |
| `at`                     | epoch ms                                        |                                                                                                                                                                                                                                                                                   |

A change never contains message text. It may contain titles and statuses (the same data the subjects already hold).

### 1.5 Proposal (collection `proposals`)

`id`, `title` (up to 120), `explanation` (up to 600), `steps` (as in a batch), `preview` (the dry-run result when created), `state` (`pending`, `applied`, `rejected`), `createdBy` (`assistant` or `session`), `createdAt`, `decidedAt`, `appliedBatchId`. At most 30 proposals can be pending; the 31st is refused with `rate_limited`.

## 2. Actors and permissions

| Operation                               | Owner (screen) | Assistant and sessions | Classifier                                                 |
| --------------------------------------- | -------------- | ---------------------- | ---------------------------------------------------------- |
| Create, edit, reorder, archive a folder | yes            | yes                    | no                                                         |
| Reactivate a folder                     | yes            | no                     | no                                                         |
| Lock or unlock a subject or folder      | yes            | no                     | no                                                         |
| Create a subject                        | yes            | yes                    | yes (outside any folder)                                   |
| Rename, edit status or description      | yes            | yes                    | status only, on subjects it created or that are not locked |
| Move a subject into or out of a folder  | yes            | yes                    | no                                                         |
| Close or reopen                         | yes            | yes                    | yes                                                        |
| Move events, rename a pending item      | yes            | yes                    | no                                                         |
| Resolve or reopen a pending item        | yes            | resolve only           | resolve only                                               |
| Link or unlink a session                | yes            | yes                    | no                                                         |
| Redirect (tombstone)                    | yes            | yes                    | no                                                         |
| Undo                                    | anything       | only its own changes   | no                                                         |
| Apply or reject a proposal              | yes            | no                     | no                                                         |
| Propose                                 | no             | yes                    | no                                                         |

How the author is known:

- The owner screen authenticates with the owner cookie; the actor is `owner`.
- The assistant adapter calls with the agent token and sends the header `X-Panel-Actor`, whose only valid values are `assistant` and `session`. The adapter maps the RPC actor `assistant` to `assistant` and `mcp`, `session` and `cli` to `session`. A missing or other value is treated as `session`, the more restricted of the two.
- The classifier is internal and writes through the same action layer with the actor `classifier`.
- The agent token never bypasses locks, the reason rule, the hourly limit or version checks, whatever the header says.
- Owner writes ignore locks (the owner can unlock) and the hourly limit. The owner screen shows a notice when a step touches a locked target.

The classifier records changes only for `subject_create`, `subject_edit` (status) and `subject_state`; its assignment of incoming events to subjects is ingest, not organization, and is not recorded one by one. It never assigns an event to a `merged` subject (it follows `mergedInto`) or to an `archived` one.

## 3. Rules enforced by the server

Each rule has a code in `error.details.rule` of a `rule_violation`, or its own error code.

| Id   | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Error                                                   |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| S-01 | Every write creates one change row per step with author, reason, before, after and batch                                                                                                                                                                                                                                                                                                                                                                                                                                       | n/a                                                     |
| S-02 | `reason` (1 to 200 characters) is required for `assistant` and `session`                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `invalid_input`                                         |
| S-03 | A tombstone is allowed only over a subject with zero events and zero pending items                                                                                                                                                                                                                                                                                                                                                                                                                                             | `rule_violation` `tombstone_not_empty`                  |
| S-04 | The destination of a redirect exists, is `open` or `closed`, is not the source, and is not a tombstone                                                                                                                                                                                                                                                                                                                                                                                                                         | `rule_violation` `destination_invalid`                  |
| S-05 | When a subject becomes a tombstone, every tombstone pointing at it is re-pointed to the new destination (change `repoint`, `causedBy` the redirect), so there is never a chain                                                                                                                                                                                                                                                                                                                                                 | n/a                                                     |
| S-06 | A locked subject or folder refuses organization writes by the assistant, sessions and classifier. A locked subject refuses: rename, edit, move, state change, session link or unlink, pending rename, redirect as source or as destination, and events moved out of or into it. A locked folder refuses: edit, archive, and subjects moved into or out of it. Posting notes and pending items (`wa_panel_post`) and ingest are not blocked, except that `subjectStatus` or `sessions` in a post to a locked subject is refused | `locked`                                                |
| S-07 | `expectedVersion`, when given, must equal the current `version` of the step target                                                                                                                                                                                                                                                                                                                                                                                                                                             | `version_conflict`                                      |
| S-08 | A batch has 1 to 50 steps; if one fails, none is applied; with `dryRun` nothing is applied and the answer reports every step, refusal and the final counts                                                                                                                                                                                                                                                                                                                                                                     | the error of the failing step, with `details.stepIndex` |
| S-09 | The assistant and sessions together may apply at most 60 steps in any 60 minutes (`panel.organizeStepsPerHour`); every step of a batch counts; undo, `repoint`, proposals and dry runs do not. Computed from the changes collection, so it survives a restart                                                                                                                                                                                                                                                                  | `rate_limited` with `details.retryAfterSec`             |
| S-10 | Counts (events per subject, open pending items, subjects per folder) are recomputed by the server after every step and never accepted from the caller                                                                                                                                                                                                                                                                                                                                                                          | n/a                                                     |
| S-11 | Nothing is deleted                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | n/a                                                     |
| S-12 | A folder can be archived only with no subjects (the owner screen may offer to move them out first)                                                                                                                                                                                                                                                                                                                                                                                                                             | `rule_violation` `group_not_empty`                      |
| S-13 | A subject can only be moved into an active folder                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `rule_violation` `group_archived`                       |
| S-14 | A closed subject can be reopened and an open one closed; a merged or archived subject cannot change state                                                                                                                                                                                                                                                                                                                                                                                                                      | `rule_violation` `subject_not_live`                     |
| S-15 | A subject or folder write that changes nothing is refused                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `rule_violation` `no_change`                            |
| S-16 | Write responses to the agent token contain only identifiers, numbers and states, never text stored in the panel                                                                                                                                                                                                                                                                                                                                                                                                                | n/a                                                     |
| S-17 | Calls with a subject id that is a tombstone, in `wa_panel_post` and in event reads, are followed to the final destination, and the response carries `redirectedFrom`                                                                                                                                                                                                                                                                                                                                                           | n/a                                                     |

The server never decides whether two subjects are the same, which title stays, how statuses combine, where each event goes, or which session continues.

## 4. Error format

Unchanged envelope `{ error: { code, message, details? } }`. New codes, added to `API_ERROR_CODES` in the contract:

| Code               | HTTP | `details`                                                                                                                                                                                                                        |
| ------------------ | ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `locked`           | 409  | `{ targetKind, targetId }`                                                                                                                                                                                                       |
| `version_conflict` | 409  | `{ targetKind, targetId, expectedVersion, currentVersion }`                                                                                                                                                                      |
| `rule_violation`   | 422  | `{ rule, targetKind?, targetId? }` with `rule` one of `tombstone_not_empty`, `destination_invalid`, `group_not_empty`, `group_archived`, `subject_not_live`, `no_change`, `unknown_reference`, `duplicate_alias`, `undo_of_undo` |
| `undo_blocked`     | 409  | `{ blockedBy: [{ changeId, op, targetKind, targetId }] }`                                                                                                                                                                        |
| `rate_limited`     | 429  | `{ limit, windowSec, retryAfterSec }`                                                                                                                                                                                            |

A failed batch adds `details.stepIndex` (zero-based) and `details.tool` to the code of the failing step. `message` is for people reading logs; the assistant instructions say to branch on `code` and `details.rule`.

## 5. Tools of the assistant

Six `wa_panel_*` tools exist today (`wa_panel_subjects`, `wa_panel_events`, `wa_panel_post`, `wa_panel_resolve`, `wa_panel_view_publish`, `wa_panel_view_update`). Two gain parameters and 21 are new: 5 reads, 13 atomic writes, 3 controls. The total is 27. Each tool is an RPC route `panel<Name>` in the `panel` module (names below), a `wa_panel_*` MCP tool, and a panel HTTP route. Their zod input schemas are in `@wa-agent/contracts` (`panel/tools.ts`) and are used by the assistant to validate the call and by the panel to validate the body.

All new tools are tier T0 in the approvals table (they touch only the panel and are reversible), are available to the actors `cli`, `mcp`, `assistant` and `session`, and use the profiles: reads `full`, `readonly`, `assistant`; writes and controls `full`, `assistant`. Read responses mark text that the owner did not write as `untrusted_*` fields, as today. Panel read tools keep marking the turn as tainted; panel write and control tools do not (assistant ADR 0007).

Common to every write tool:

- `reason`: string, 1 to 200, required.
- `expectedVersion`: integer, optional; see S-07.
- Response: `{ changeId, target: { kind, id, version } }` plus the extra fields listed. No stored text.

### 5.1 Reads

| Tool (RPC)                                     | Input                                                                                                                                                                                                 | Output                                                                                                                                                                                                                                                                                                                                                                                |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wa_panel_subjects` extended (`panelSubjects`) | `state?` (`open`, `closed`, `merged`, `archived`), `groupId?` (an id or `"none"`), `includeRedirects?` (boolean, adds tombstones to the default `open` and `closed`), `limit?` (1 to 200, default 50) | `subjects[]`: id, title, status, state, `groupId`, `locked`, `version`, `mergedInto`, `openPendingCount`, `lastActivityAt`, sessions. Text fields as `untrusted_*`                                                                                                                                                                                                                    |
| `wa_panel_subject_get` (`panelSubjectGet`)     | `subjectId`                                                                                                                                                                                           | `subject` (all fields, including `description`), `group` (`{ id, title }` or null), `sessions[]`, `eventCounts` (`byKind`, `total`, `pendingOpen`, `pendingDone`), `firstActivityAt`, `lastActivityAt`, `tombstones[]` (ids of tombstones pointing at it), `version`, `locked`. Called on a tombstone it returns the tombstone itself                                                 |
| `wa_panel_events` extended (`panelEvents`)     | `subjectId?` (id, `"none"` or absent), `filter?`, `kinds?` (event kinds), `from?`, `to?` (epoch ms), `limit?` (1 to 200), `before?` (epoch ms)                                                        | `events[]` with id, `subjectId`, `movedFrom`, kind, summary, origin (WhatsApp message id or chat message id), pending, `at`; `subject` when a concrete subject is given; `redirectedFrom` when a tombstone was followed                                                                                                                                                               |
| `wa_panel_groups` (`panelGroups`)              | `state?` (`active`, `archived`; default `active`)                                                                                                                                                     | `groups[]`: id, title, description, color, order, state, `locked`, `subjectCount`, `version`                                                                                                                                                                                                                                                                                          |
| `wa_panel_compare` (`panelCompare`)            | `subjectIdA`, `subjectIdB`                                                                                                                                                                            | `a`, `b` (each: id, title, status, `groupId`, state, `locked`, session codes, `eventCountsByKind`, `pendingOpen`, `firstActivityAt`, `lastActivityAt`) and `shared`: `sessions` (codes in both), `sessionsOnlyA`, `sessionsOnlyB`, `activityOverlapMs` (0 when disjoint), `gapMs` (0 when they overlap), `sharedSourceMessageIds` (up to 50). No verdict field                        |
| `wa_panel_find_similar` (`panelFindSimilar`)   | exactly one of `subjectId` or `text`; `limit?` (1 to 10, default 5)                                                                                                                                   | `candidates[]`: `subjectId`, title (untrusted), `signals`: `titleTokenOverlap` (0 to 1), `sharedSessions` (codes), `activityOverlapMs`, `gapMs`. A candidate must have `titleTokenOverlap` of at least 0.3 or a shared session. Ordered by `titleTokenOverlap`, then number of shared sessions, then recency. No score and no verdict. With `text`, only the title signal is computed |
| `wa_panel_changes` (`panelChanges`)            | `subjectId?`, `groupId?`, `batchId?`, `actor?`, `since?`, `until?` (epoch ms), `limit?` (1 to 200, default 50), `before?` (epoch ms), `includeUndone?` (default true)                                 | `changes[]` as in section 1.4, with `undone` (boolean)                                                                                                                                                                                                                                                                                                                                |

`titleTokenOverlap` is the Jaccard overlap of the title tokens (lower case, accents removed, split on non-alphanumeric characters, tokens shorter than 3 characters dropped). It is a structural signal; the server does not interpret meaning.

### 5.2 Atomic writes

Each changes one thing and writes one change row (except where noted).

| Tool (RPC, step name)                                                    | Input                                                                                                                        | Effect                                                                                                                                                       | Undo                                                                           | Extra response fields                                                  |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| `wa_panel_group_create` (`panelGroupCreate`, `group_create`)             | `title`, `description?`, `color?`                                                                                            | Creates an empty active folder                                                                                                                               | Archives it, if still empty                                                    | `target.id`                                                            |
| `wa_panel_group_edit` (`panelGroupEdit`, `group_edit`)                   | `groupId`, `field` (`title`, `description`, `color`, `order`), `value` (string, null for `description`, integer for `order`) | Sets one field                                                                                                                                               | Restores the previous value                                                    |                                                                        |
| `wa_panel_group_archive` (`panelGroupArchive`, `group_archive`)          | `groupId`                                                                                                                    | Archives the folder; refused when it has subjects (S-12)                                                                                                     | Reactivates                                                                    |                                                                        |
| `wa_panel_subject_create` (`panelSubjectCreate`, `subject_create`)       | `title`, `groupId?`, `status?`                                                                                               | Creates an empty open subject                                                                                                                                | Sets it `archived`, if still without events                                    | `target.id`                                                            |
| `wa_panel_subject_rename` (`panelSubjectRename`, `subject_rename`)       | `subjectId`, `title` (1 to 120)                                                                                              | Sets the title                                                                                                                                               | Restores it                                                                    |                                                                        |
| `wa_panel_subject_edit` (`panelSubjectEdit`, `subject_edit`)             | `subjectId`, `field` (`status`, `description`), `value` (string up to 600; null for `description`)                           | Sets the text. The caller writes the combined text; the server never combines texts                                                                          | Restores it                                                                    |                                                                        |
| `wa_panel_subject_move` (`panelSubjectMove`, `subject_move`)             | `subjectId`, `groupId` (id or null)                                                                                          | Puts the subject in a folder or takes it out                                                                                                                 | Restores the previous folder                                                   |                                                                        |
| `wa_panel_subject_state` (`panelSubjectState`, `subject_state`)          | `subjectId`, `state` (`open`, `closed`)                                                                                      | Closes or reopens                                                                                                                                            | Restores the state                                                             |                                                                        |
| `wa_panel_events_move` (`panelEventsMove`, `events_move`)                | `eventIds` (1 to 50), `toSubjectId` (id or null)                                                                             | Moves the events and their pending items, sets `movedFrom`, recalculates both subjects, raises `lastActivityAt` of the destination to the newest moved event | Each event returns to the subject it left                                      | `movedEventIds`, `subjects[]` (`id`, `eventCount`, `openPendingCount`) |
| `wa_panel_pending_rename` (`panelPendingRename`, `pending_rename`)       | `eventId`, `title` (1 to 200)                                                                                                | Sets the title of the event's pending item                                                                                                                   | Restores it                                                                    |                                                                        |
| `wa_panel_session_link` (`panelSessionLink`, `session_link`)             | `subjectId`, `code` (1 to 40), `name?` (up to 200)                                                                           | Links a work session to the subject (the same code can be linked to several subjects)                                                                        | Unlinks                                                                        |                                                                        |
| `wa_panel_session_unlink` (`panelSessionUnlink`, `session_unlink`)       | `subjectId`, `code`                                                                                                          | Unlinks the session                                                                                                                                          | Links again                                                                    |                                                                        |
| `wa_panel_subject_redirect` (`panelSubjectRedirect`, `subject_redirect`) | `fromSubjectId`, `toSubjectId`                                                                                               | Turns the source into a tombstone pointing at the destination (S-03, S-04, S-05). The source keeps its stored sessions, which are ignored for routing        | The source becomes a normal, empty subject again; re-pointed tombstones return | `repointed[]`                                                          |

Existing tools, changed:

- `wa_panel_post`: an existing `subjectId` that is a tombstone is followed (S-17); `subjectStatus` and `sessions` produce `subject_edit` and `session_link` changes with the author; `newSubjectTitle` produces `subject_create`. It stays available with `reason` optional, because it is the assistant's note tool; when a change row is written the reason is `null`.
- `wa_panel_resolve`: produces `pending_resolve`. The owner screen also gets `pending_reopen` (existing reopen route).
- `wa_panel_view_publish`, `wa_panel_view_update`: unchanged, not recorded as changes.

### 5.3 Controls

| Tool (RPC)                          | Input                                                                                                                 | Effect                                                                                                                                                                                                                                                                                      |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wa_panel_batch` (`panelBatch`)     | `steps` (1 to 50: `{ tool, input, as?, expectedVersion? }` where `tool` is a step name from 5.2), `reason`, `dryRun?` | See section 5.4                                                                                                                                                                                                                                                                             |
| `wa_panel_undo` (`panelUndo`)       | exactly one of `changeId` or `batchId`; `reason?`                                                                     | Section 6                                                                                                                                                                                                                                                                                   |
| `wa_panel_propose` (`panelPropose`) | `title` (up to 120), `explanation` (up to 600), `steps` (as in the batch)                                             | Creates a proposal and its preview; changes nothing else. Returns `{ proposalId, preview }`. The assistant then tells the owner in the channel of the conversation. Proposals do not count for S-09 and may include steps that would be refused now (locked targets, over the hourly limit) |

### 5.4 Batch format

```json
{
  "reason": "same production ticket, created twice",
  "dryRun": true,
  "steps": [
    { "tool": "events_move", "input": { "eventIds": ["e1", "e2"], "toSubjectId": "s_tickets" } },
    {
      "tool": "subject_edit",
      "input": {
        "subjectId": "s_tickets",
        "field": "status",
        "value": "Window approved; Saturday to confirm"
      },
      "expectedVersion": 7
    },
    { "tool": "subject_redirect", "input": { "fromSubjectId": "s_dup", "toSubjectId": "s_tickets" } }
  ]
}
```

- `input` is the input of the tool without `reason` (the batch carries one) and without `expectedVersion` (given per step, beside `input`).
- A step may carry `as` (1 to 40 characters, unique in the batch). Where a later step expects the id of a folder or subject, it may give `{ "ref": "<as>" }` instead of a string; the id is the one created by the earlier step. An unknown or later reference is `rule_violation` `unknown_reference`; a repeated `as` is `duplicate_alias`. Only `group_create` and `subject_create` produce references.
- Steps are evaluated in order, each against the state the previous steps would leave. Applying runs inside one database transaction (the panel database is a single-node replica set); `dryRun` runs the same code and aborts the transaction.

Response:

```json
{
  "dryRun": true,
  "ok": true,
  "batchId": null,
  "steps": [
    {
      "index": 0,
      "tool": "events_move",
      "status": "would_apply",
      "effect": { "movedEventIds": ["e1", "e2"] },
      "error": null
    },
    {
      "index": 1,
      "tool": "subject_edit",
      "status": "would_apply",
      "effect": {
        "target": { "kind": "subject", "id": "s_tickets" },
        "fields": { "status": { "changed": true } }
      },
      "error": null
    },
    {
      "index": 2,
      "tool": "subject_redirect",
      "status": "would_apply",
      "effect": { "target": { "kind": "subject", "id": "s_dup" }, "repointed": [] },
      "error": null
    }
  ],
  "totals": {
    "subjects": [
      {
        "id": "s_tickets",
        "eventCount": 16,
        "openPendingCount": 3,
        "state": "open",
        "groupId": "g_atlas",
        "mergedInto": null
      },
      {
        "id": "s_dup",
        "eventCount": 0,
        "openPendingCount": 0,
        "state": "merged",
        "groupId": null,
        "mergedInto": "s_tickets"
      }
    ],
    "groups": [{ "id": "g_atlas", "subjectCount": 3 }]
  }
}
```

- With `dryRun`, the answer is 200 even when a step would be refused: `ok` is false, the failing steps have `status: "refused"` with an `error` (`code`, `details`), and steps after a refusal are still evaluated when they do not depend on it, otherwise `status: "skipped"`. The preview text fields are limited to ids and numbers; titles are not echoed.
- Created entities appear in a preview with ids of the form `preview:<as>`.
- Without `dryRun`, success returns `ok: true`, a real `batchId`, each step `status: "applied"` and the `changeIds` of the step, and `totals`. A failure returns the error of the failing step (section 4) and nothing is applied.
- `effect` has no stored text. For `events_move` it carries `movedEventIds`; for creations `createdId`; otherwise the target and the names of the changed fields with `changed` true.

## 6. Undo

`wa_panel_undo` and `POST /api/organize/undo` take a `changeId` or a `batchId` (a batch is undone as a whole, in reverse order, all or nothing). With `dryRun` (HTTP and owner screen only) the answer says whether it would be refused.

- An undo writes a change `op: "undo"` with `undoOf` set and `before` and `after` swapped; the original gets `undoneBy`. The `causedBy` children of a change (`repoint`) are undone with it.
- An undo of an undo is refused (`rule_violation` `undo_of_undo`); to redo, repeat the operation.
- Dependency rule: a change C is blocked when a later change D that is not undone touches the same target and at least one of the same `fields` (for `events_move`: shares any event id with it). A change on a different field of the same target does not block (resolving a pending item does not block moving its event back). Undoing `subject_create` or `group_create` is also blocked while the new subject still has events, or the new folder still has subjects, and while any later change targets it. A blocked undo is `undo_blocked` with `blockedBy`.
- Authority: the owner may undo any change, the assistant only changes whose actor is `assistant`, a session only those whose actor is `session`. A change by another author is `forbidden`.
- Undo ignores locks only for the owner; for the assistant, undoing a change on a locked target is `locked`.
- After an undo, counts are recomputed (S-10).

## 7. Panel HTTP API

Paths under `/api`. Auth: `owner` is the owner cookie (with an accepted `Origin` on writes), `agent` is the agent token. Bodies and responses are the contract schemas. Errors as in section 4.

| Method | Path                            | Auth         | Body or query                                                                                                                                                                                                                                                                                                   | Response                                                          |
| ------ | ------------------------------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| GET    | `/api/groups`                   | owner, agent | `?state=`                                                                                                                                                                                                                                                                                                       | `{ groups: Group[] }`                                             |
| POST   | `/api/groups`                   | owner        | `{ title, description?, color? }`                                                                                                                                                                                                                                                                               | `{ group, change }` (owner screen; same action as `group_create`) |
| PATCH  | `/api/groups/:id`               | owner        | `{ field, value, expectedVersion?, reason? }` where `field` also accepts `locked` (boolean) and `state` (`active`, `archived`)                                                                                                                                                                                  | `{ group, change }`                                               |
| GET    | `/api/subjects`                 | owner, agent | `?state=&groupId=&includeRedirects=&limit=`                                                                                                                                                                                                                                                                     | `{ subjects }`                                                    |
| GET    | `/api/subjects/:id`             | owner, agent |                                                                                                                                                                                                                                                                                                                 | `{ subject }` (tombstones returned as such)                       |
| GET    | `/api/subjects/:id/detail`      | owner, agent |                                                                                                                                                                                                                                                                                                                 | the `wa_panel_subject_get` output                                 |
| PATCH  | `/api/subjects/:id`             | owner        | `{ title?, state?, status?, description?, groupId?, locked?, expectedVersion?, reason? }`                                                                                                                                                                                                                       | `{ subject, changes }`; each field is its own change in one batch |
| GET    | `/api/events`                   | owner, agent | existing query plus `?kinds=&from=&to=`                                                                                                                                                                                                                                                                         | `{ events, subject?, redirectedFrom? }`                           |
| PATCH  | `/api/events/:id`               | owner        | `{ subjectId }`                                                                                                                                                                                                                                                                                                 | `{ event }`; goes through `events_move` with history              |
| GET    | `/api/compare`                  | owner, agent | `?a=&b=`                                                                                                                                                                                                                                                                                                        | `wa_panel_compare` output                                         |
| GET    | `/api/similar`                  | owner, agent | `?subjectId=` or `?text=`, `&limit=`                                                                                                                                                                                                                                                                            | `wa_panel_find_similar` output                                    |
| GET    | `/api/changes`                  | owner, agent | the `wa_panel_changes` filters                                                                                                                                                                                                                                                                                  | `{ changes }`                                                     |
| GET    | `/api/changes/:id/undo-preview` | owner        |                                                                                                                                                                                                                                                                                                                 | `{ ok, blockedBy[] }`                                             |
| POST   | `/api/organize/<step>`          | owner, agent | one per step name, with dashes (`group-create`, `group-edit`, `group-archive`, `subject-create`, `subject-rename`, `subject-edit`, `subject-move`, `subject-state`, `events-move`, `pending-rename`, `session-link`, `session-unlink`, `subject-redirect`): the tool input plus `reason` and `expectedVersion?` | the tool response                                                 |
| POST   | `/api/organize/batch`           | owner, agent | batch body                                                                                                                                                                                                                                                                                                      | batch response                                                    |
| POST   | `/api/organize/undo`            | owner, agent | `{ changeId }` or `{ batchId }`, `dryRun?`                                                                                                                                                                                                                                                                      | `{ undoChangeIds, revertedChangeIds }` or `{ ok, blockedBy[] }`   |
| GET    | `/api/proposals`                | owner, agent | `?state=`                                                                                                                                                                                                                                                                                                       | `{ proposals }`                                                   |
| POST   | `/api/proposals`                | agent        | `{ title, explanation, steps }`                                                                                                                                                                                                                                                                                 | `{ proposal }`                                                    |
| POST   | `/api/proposals/:id/apply`      | owner        | `{ skipSteps?: number[] }` (indexes the owner unchecked)                                                                                                                                                                                                                                                        | batch response; the proposal becomes `applied`                    |
| POST   | `/api/proposals/:id/reject`     | owner        |                                                                                                                                                                                                                                                                                                                 | `{ proposal }`                                                    |

Rules for the routes:

- The agent token reaches only the routes marked `agent`. It cannot set `locked`, reactivate a folder, apply or reject a proposal.
- Applying a proposal re-runs the preview first against the current state; if any remaining step would be refused for a reason other than a lock, nothing is applied and the answer is 409 with the new preview. The owner's apply ignores locks and `expectedVersion` (the owner just reviewed the preview); the preview marks locked targets.
- `reason` in owner requests defaults to null.
- The panel bus (`/api/stream`) publishes new `change` payloads: `{ type: "group", groupId }`, `{ type: "organize", batchId or changeId }` and `{ type: "proposal", proposalId }`, besides the existing `subject` and `event`.
- `GET /api/health` also reports `contractVersion`.

## 8. The screen

Texts come from the single pt-BR catalog (`web/src/features/groups/`, `web/src/features/settings/`); the strings below describe behavior.

- Subject list grouped by folder, collapsible, with the number of subjects per folder, then a "Fora de pasta" section. Folder color and title are shown; archived folders are hidden by default.
- Move: row action and multi-select; "Mover para a pasta" lists active folders and "Fora de pasta"; creating a folder is possible from that list.
- Folder actions: rename, describe, color, reorder, lock, archive, reactivate (owner only).
- Subject actions: rename, edit status and description, lock, close and reopen, merge.
- Merge ("Mesclar em..."): the owner picks the destination; the screen builds a batch (move all events, link the sessions of the source to the destination, redirect), shows the dry-run preview with the list of events that can be unchecked and a field for the final status, and applies on "Aplicar". Unchecked events stay in the source, so the redirect step is dropped and the source is not tombstoned (the screen says so).
- After applying, a toast "<actor> mesclou X em Y" with Undo stays for `panel.undoToastSeconds` (default 10); the batch also stays in the history. The same toast appears for changes made by the assistant, produced from the `organize` bus event.
- Tombstone: opening the link of a merged subject navigates to the destination and shows a one-line notice with the origin.
- Proposal cards "Aplicar?" with title, explanation, the step list with checkboxes, and Apply, Reject; steps touching a locked target show a marker.
- History: per subject and per folder, with actor, reason, before and after, batch, and Undo with the dependency explanation when blocked.
- Accessibility: every action reachable by keyboard, targets of 44 px on touch, respects reduced motion, announcements for the toast.

## 9. Duty of the panel in the instructions (phase 2)

Implements assistant ADR 0007 for the assistant and the panel. The text of every instruction lives in the assistant catalog, `panel` namespace, English source, pt-BR translation; keys `duty.persona.*`, `duty.unavailable`, `duty.mcp`.

1. Persona section: part of the fixed instructions for every channel. It says what the panel is; when to update it (a pending item created or resolved, a change of direction, a new subject); when to reorganize (folders, merges); the method (read and compare first with `wa_panel_subject_get`, `wa_panel_compare`, `wa_panel_find_similar`; build a batch; preview with `dryRun`; apply with a reason; tell the owner what was done and how to undo; when unsure, the target is locked, or the hourly limit is reached, `wa_panel_propose` instead of forcing); to branch on error codes. Changing it rotates the session once.
2. Panel block: still built every turn. It gains the folder of each subject and, up to five, the latest organization changes made by the owner (operation and ids, no text) in the last 24 hours. When the panel does not answer, it becomes one line from the catalog key `duty.unavailable` (in en-US: the subjects panel is unavailable now and what changes must be recorded when it returns), instead of disappearing. A panel that was never configured adds no block.
3. MCP server instructions: a paragraph about the panel in the instructions the `wa-mcp` server hands to a client at start.
4. Channel pack: defined in the chat spec.

Measurement:

- The assistant records per turn `panelWriteCalls` (integer, number of panel write or control tools called) in the turn record. A new RPC `agentTurnStats` (`{ since, until }`) returns `{ turns: [{ turnId, at, channel, panelWriteCalls }] }` with no text.
- The panel records a correction (collection `classifier_corrections`: `at`, `kind` one of `pending_resolved`, `pending_opened`, `status_changed`, `subjectId`, `turnWindow`) whenever the classifier, while processing a batch that contains the assistant reply of a turn, resolves or opens a pending item or changes a status for that batch. A turn "changed something" when `panelWriteCalls > 0` or it has a correction. The rate is turns with a correction divided by turns that changed something.
- `GET /api/health/duty?weeks=` (owner; default 4, up to 26) returns `{ weeks: [{ weekStart, turns, turnsWithPanelWrite, turnsWithChange, classifierCorrections, correctionRate }] }`. The health screen shows it. The initial target is a rate below 10%. It is indicative and blocks nothing.

Taint: the pipeline's list of tools that leave a turn clean gains the panel write and control tools; read tools stay out of it. A test calls every write and control tool against a panel fixture that holds third-party text and asserts that no response contains any of it.

## 10. Settings area (phase 2)

A gear icon at the top of the panel opens Settings: sections Limits, Conversation, Chat and files, Organization, Alerts, Read only, History (desktop: sections on the left, settings on the right; phone: groups). Each setting shows the current value, the default, the allowed range, a "pede código" mark when raising it needs the code, and "Voltar ao padrão". It is additive: editing the configuration file and reloading still works, and no existing lock disappears.

### 10.1 How a change is applied

1. The owner changes values and taps Save. The panel sends `PATCH /api/settings/assistant` (owner only) with the version read.
2. The panel calls the assistant RPC `assistantConfigPropose`. The assistant validates with the configuration schema and classifies each key with the existing rule (`config-diff`): tighter or neutral is written and reloaded at once; looser is held and returned as "needs code" with the list.
3. The screen opens the authenticator card (the one used by the chat) for the held changes. The code goes `POST /api/settings/assistant/confirm` to `assistantConfigConfirm` and to the gate with the existing attempt limits; it is never stored or logged.
4. Accepted code: the held changes are written, the approved configuration is updated, the history records who, when, from and to, and that a code confirmed it. Wrong, expired or exhausted: nothing changes.

### 10.2 Assistant routes and actor rule

- RPC `assistantConfigGet` returns `{ version, values }` with each key's value, default, range, unit, application time and rule. `assistantConfigPropose` takes `{ expectedVersion, changes: { "<key>": value or null (null = default) } }` and returns `{ applied: [keys], pending: null or { confirmationId, loosening: [{ key, from, to }], expiresAt } }`. `assistantConfigConfirm` takes `{ confirmationId, code }`. `assistantConfigCancel` takes `{ confirmationId }`.
- These routes accept only the command-line actor. The actors `assistant`, `session` and `mcp` are refused, and there is no MCP tool for them. A stale `expectedVersion` (the approved configuration changed meanwhile) is `version_conflict`. A confirmation expires after 10 minutes.
- Panel HTTP: `GET /api/settings`, `PATCH /api/settings/assistant`, `POST /api/settings/assistant/confirm` (body `{ confirmationId, code }`; 403 `gate_denied` with `details.attemptsLeft`; 410 `confirmation_expired`; 429 when the gate paused), `POST /api/settings/assistant/cancel`, `PATCH /api/settings/panel`, `GET /api/settings/history`. All owner only, with an accepted Origin on writes.
- `GET /api/settings` returns `{ assistant: { version, values }, panel: { version, values }, readOnly: [...], usage: { accounts: [{ label, fiveHourPercent, weeklyPercent, blocked, measuredAt }] } }`. `usage` comes from the account manager through an assistant RPC `accountUsage`; it is omitted when the manager is absent.

### 10.3 What can be adjusted

Keys already in the assistant configuration keep their names and the existing loosening rule. New keys are named here and registered in the settings list of `@wa-agent/contracts` (`settings/settings.ts`: key, default, range, unit, when it applies, owner). Later phases register theirs (the chat spec lists them).

Assistant configuration (loosening rule of `config-diff`):

| Key                                             | Default    | Range              | Applies       | Rule                                                                     |
| ----------------------------------------------- | ---------- | ------------------ | ------------- | ------------------------------------------------------------------------ |
| `assistant.limits.runsPerHour` (turns per hour) | 20         | 1 to 120           | at once       | raising asks for the code; cannot be turned off                          |
| `assistant.limits.dailyBudgetUsd` (daily limit) | off (null) | 1 to 500, or off   | at once       | turning off or raising asks for the code; turning on or lowering is free |
| `assistant.runner.maxBudgetUsdPerRun`           | off        | 0.5 to 50, or off  | at once       | same                                                                     |
| `assistant.limits.repliesPerMinute`             | 12         | 1 to 60            | at once       | raising asks for the code                                                |
| `assistant.limits.circuitBreakerFailures`       | 3          | 1 to 10            | at once       | raising asks for the code                                                |
| `assistant.runner.maxTurns` (steps per reply)   | 250        | 10 to 1000         | next reply    | raising asks for the code                                                |
| `assistant.runner.wallClockSec`                 | 600        | 60 to 1800         | next reply    | raising asks for the code                                                |
| `assistant.runner.idleSec`                      | 120        | 30 to 600          | next reply    | raising asks for the code                                                |
| `assistant.approvals.ttlSec`                    | 600        | 60 to 1800         | next card     | raising asks for the code                                                |
| `assistant.session.rotateAfterTurns`            | 40         | 5 to 200           | next rotation | neutral, no code                                                         |
| `assistant.session.rotateAfterIdleHours`        | 12         | 1 to 72            | next rotation | neutral, no code                                                         |
| `assistant.alerts.planUsagePercent` (new)       | 80         | 50 to 100, or off  | at once       | neutral (only warns)                                                     |
| `assistant.alerts.dailyTurns` (new)             | 150        | 20 to 1000, or off | at once       | neutral (only warns)                                                     |

The ranges of this table are the ones the screen enforces and the registry carries; the assistant's file schema accepts wider positive integers and still decides, so a proposal is validated by both. In the registry the daily dollar limit defaults to off (`null`) while its schema fallback stays `5`. The default of the daily dollar limit: setup writes `null` for a subscription login and `5` for an API-key login (the installer asks when the login type cannot be determined with certainty). The schema's fallback for a configuration that lacks the key stays `5`, so no existing installation becomes looser on its own. The per-reply limit is already off by default.

Panel configuration (affects only the panel; everything reversible; no code; recorded in the history):

| Key                                                                               | Default | Range                             | Applies |
| --------------------------------------------------------------------------------- | ------- | --------------------------------- | ------- |
| `panel.organizeStepsPerHour` (steps per hour of the assistant and sessions, S-09) | 60      | 0 to 300 (0 means proposals only) | at once |
| `panel.undoToastSeconds`                                                          | 10      | 5 to 30                           | at once |

Read only (shown, never editable there): send policy (mode, recipients, groups), the authenticator gate, shell access, accounts and backends queue, permission mode, tool tiers, and whether the web channel is enabled.

The assistant changes no configuration: the routes accept only the owner's panel session, and it may only suggest an adjustment in an answer.

### 10.4 Plan usage and alerts

The plan usage of each account (the 5-hour and the weekly windows) is read through the account manager and shown at the top of Settings and, later, of the chat. Passing `assistant.alerts.planUsagePercent` raises an informational notice; passing `assistant.alerts.dailyTurns` turns in a day raises another. Neither blocks. When an account hits its limit, today's behavior stays: the request is kept and resumed. The estimated dollar cost keeps being computed and shown as a reference.

### 10.5 History

Collections `settings` (panel keys with a `version`) and `settings_changes` in the panel database: `id`, `at`, `scope` (`assistant` or `panel`), `key`, `from`, `to`, `confirmedWithCode` (boolean). The History section lists them.

## 11. Acceptance criteria

Each criterion is automated unless it says otherwise. "Fake Claude" is the scripted model used by the assistant tests. Database tests use the real MongoDB of the panel test setup.

### 11.1 Data model and server rules

- AC-O-01. Given a folder "Atlas project" and a subject, when the subject is moved into the folder, then the subject carries `groupId`, `version` increases by 1, the folder `subjectCount` is 1 and a `subject_move` change exists with `before.groupId` null.
- AC-O-02. Given a subject in an archived folder, when the move is attempted, then it is refused with `rule_violation` `group_archived`.
- AC-O-03. Given a folder with one subject, when it is archived, then it is refused with `group_not_empty`; given the subject moved out, then archiving succeeds.
- AC-O-04. Given any write by the assistant without `reason`, then it is refused as `invalid_input`; given the owner, then it succeeds with `reason` null.
- AC-O-05. Given a subject A with 3 pending items and B with 1, when a batch moves the events of A to B and redirects A to B, then B shows 4 pending items, A is `merged` with `mergedInto` B, `GET /api/subjects/A` returns the tombstone, event reads of A answer with the events of B and `redirectedFrom` A, and undoing the batch returns exactly the events of A with their pending items to A and A becomes an ordinary empty subject.
- AC-O-06. Given a redirect over a subject that has events, when applied, then it is refused with `tombstone_not_empty`; given a subject with no events, then the redirect is accepted (a pending item always belongs to an event, so zero events implies zero pending items).
- AC-O-07. Given a redirect whose destination is a tombstone, or the source itself, or an archived subject, then it is refused with `destination_invalid`.
- AC-O-08. Given tombstone A pointing at B, when B is redirected to C, then A points at C afterwards, one `repoint` change with `causedBy` set exists, and no tombstone points at a tombstone; given undo of the B to C redirect, then A points at B again.
- AC-O-09. Given a subject locked by the owner, when the assistant tries rename, edit, move, state, session link, events move out or in, or redirect as source or destination, then each is refused with `locked`, which names the target (`targetKind`, `targetId`); given a locked folder, when the assistant moves a subject in or out, edits or archives the folder, then each is refused with `locked`.
- AC-O-10. Given a locked subject, when the assistant calls `wa_panel_post` with only a note, then it succeeds; when the call carries `subjectStatus`, then it is refused with `locked`.
- AC-O-11. Given a locked subject, when the owner edits it, then it succeeds and the screen showed a notice; given the classifier, when it tries to change the status of the locked subject, then it is refused and no change is written.
- AC-O-12. Given the agent token, when it sends `locked: true` or applies a proposal, then it is `forbidden`.
- AC-O-13. Given a subject at version 5, when a write carries `expectedVersion` 4, then it is refused with `version_conflict` and `currentVersion` 5, and nothing changes; with 5 it succeeds and the version becomes 6.
- AC-O-14. Given the classifier edited a subject after the assistant read it, when the assistant writes with the old `expectedVersion`, then the write is refused (S-07).
- AC-O-15. Given a batch of 51 steps, then it is refused as `invalid_input`; given a batch whose step 3 is invalid, then no step is applied, the error carries `details.stepIndex` 2 and the database is unchanged.
- AC-O-16. Given `dryRun`, then no document, no count, no version and no change row changes, the answer lists each step with its status, refusals and `totals`, and created entities use `preview:` ids; given a dry run with a refused step, then the answer is 200 with `ok` false.
- AC-O-17. Given a batch where a step creates a folder with `as` and later steps use `{ ref }` to move two subjects into it, when applied, then the ids resolve to the created folder; given an unknown `ref`, then `unknown_reference`; given a repeated `as`, then `duplicate_alias`.
- AC-O-18. Given 60 steps applied in the last hour by the assistant and sessions together, when another step (or a batch) is sent, then it is `rate_limited` with `retryAfterSec`; given a dry run, a proposal, an undo or a repoint, then they do not count; given the owner, then no limit applies; given the process restarted, then the count is still right.
- AC-O-19. Given any step, then the counts of events, pending items and subjects per folder returned afterwards equal a recount from the stored events, whatever the caller sent.
- AC-O-20. Given a step that changes nothing, then it is refused with `no_change`.
- AC-O-21. Given a write tool response, then it contains only identifiers, numbers and states: with a fixture whose titles, statuses and summaries hold a marker string, no write or control response contains the marker.
- AC-O-22. Given the classifier receives a message for a subject that was merged, then the event is assigned to the final destination; given an archived subject, then it is not used.
- AC-O-23. Given the classifier creates a subject, then it is outside any folder and a `subject_create` change with actor `classifier` exists; given it assigns 20 events, then no change rows are written for the assignments.

### 11.2 Undo

- AC-O-24. Given a `subject_rename` by the assistant, when the assistant undoes it, then the title returns, an `undo` change with `undoOf` exists and the original shows `undoneBy`.
- AC-O-25. Given a rename followed by a second rename of the same subject, when the first is undone, then it is refused with `undo_blocked` naming the second; given the second undone first, then the first can be undone.
- AC-O-26. Given a move of events followed by the resolution of one pending item among them, when the move is undone, then it succeeds (different fields) and the resolved state is kept.
- AC-O-27. Given a move of events followed by another move of one of those events, then undoing the first is `undo_blocked`.
- AC-O-28. Given changes made by the owner, when the assistant tries to undo one, then it is `forbidden`; given a change by the assistant, when a session tries, then `forbidden`; given the owner, then any change can be undone.
- AC-O-29. Given a batch of four steps, when undone, then all four revert in reverse order or none does; given one step blocked, then none reverts.
- AC-O-30. Given a `subject_create` whose subject received events, then undoing it is `undo_blocked`; given it still empty, then the subject becomes `archived` and disappears from default lists.
- AC-O-31. Given an undo, then an undo of that undo is refused with `rule_violation` `undo_of_undo`.
- AC-O-32. Given a change on a locked target, when the assistant undoes its own earlier change on it, then it is `locked`; given the owner, then it succeeds.

### 11.3 Read tools

- AC-O-33. Given subjects inside and outside folders, when `wa_panel_subjects` is called with `groupId: "none"`, then only subjects with no folder are returned; with `includeRedirects`, tombstones appear.
- AC-O-34. Given `wa_panel_subject_get` on a subject with sessions, events and a tombstone pointing at it, then the answer carries the counts per kind, the first and last activity, the sessions, the tombstone id, the lock and the version.
- AC-O-35. Given `wa_panel_events` with `kinds`, `from` and `to`, then only matching events return; given a tombstone id, then the events of the destination return with `redirectedFrom`.
- AC-O-36. Given `wa_panel_compare` of two subjects, then the answer has no verdict field and the shared and exclusive sessions, overlap, gap and shared source messages are right for a fixture.
- AC-O-37. Given `wa_panel_find_similar` with a subject whose title shares tokens with another and whose session is shared with a third, then both appear with their signals, ordered by title overlap, then shared sessions; a subject with neither signal does not appear; with `text`, only the title signal is present; with both `subjectId` and `text`, `invalid_input`.
- AC-O-38. Given changes by several actors, when `wa_panel_changes` is called with `actor: "assistant"` and `since` set to the start of the day, then only the assistant's changes of that day return, with their batch and `undone` flags.

### 11.4 Three worked scenarios (end-to-end with a fake Claude)

Fixture names are fictional: folder "Atlas project", subjects "Production tickets", "Production change window", "Atlas deploy", "Atlas infrastructure", "Beta monthly report", "Beta reports".

- AC-O-39. Scenario 1, clear duplicate. Given "Production tickets window" with 2 events and 1 open pending item "Approve Saturday window" and no session, and "Production tickets" in "Atlas project" with 14 events, 2 pending items and the session code `infra-atlas`, when the fake model runs `wa_panel_find_similar`, `wa_panel_compare`, then `wa_panel_batch` with `dryRun` (`events_move` of the 2 events, `subject_edit` of the status, `subject_redirect`), then the same batch applied with the reason "same production ticket created twice", then the history shows, in this order, the read calls, the dry run (no change rows), and one batch with three changes with actor `assistant` and the reason; "Production tickets" has 16 events and 3 open pending items, the duplicate is a tombstone, and the final message to the owner mentions how to undo it.
- AC-O-40. Scenario 1, when it does not fit. Given "Production tickets" locked, when the same dry run is sent, then it answers `ok: false` with `locked` on the first step; the fake model then calls `wa_panel_propose` with the same steps and no change row exists; the proposal is `pending`.
- AC-O-41. Scenario 2, partial overlap. Given "Atlas deploy" (6 events) and "Atlas infrastructure" (12 events: 4 build, 6 network, 2 about opening a port for the deploy), when the fake model compares them and decides they are neighbors, then it sends a batch with `group_create` ("Atlas project", `as: "g"`), two `subject_move` steps using `{ ref: "g" }`, `events_move` of the 4 build events to "Atlas deploy" and two `subject_edit` steps; dry run first, then applied. Then the 2 port events remain in "Atlas infrastructure", no tombstone exists, and the model's final message asks whether to move them.
- AC-O-42. Scenario 3, work session in progress. Given "Beta monthly report" linked to the session code `report-beta` (active, as the fake session list says) and "Beta reports" linked to another session, when the owner asks to join them, then the fake model reads both subjects and the session list, sends `wa_panel_propose` (move events, `session_link` of `report-beta` to the destination, redirect) and asks the question in the channel of the conversation; no change row is written until the owner applies; given the owner applies the proposal, then the changes are written with `proposalId`, actor `owner`.
- AC-O-43. Given the fake model, when it applies a merge and tells the owner, then the message names the subjects and counts that the previous response gave (the scenario text is checked against the batch response, not a fixed string).

### 11.5 Proposals

- AC-O-44. Given a proposal, when the assistant creates it, then no subject, folder or event changes, a `pending` proposal with a stored preview exists, and creating it does not count for the hourly limit; the 31st pending proposal is `rate_limited`.
- AC-O-45. Given a pending proposal, when the owner applies it with 1 of 3 steps unchecked, then only the other two apply as one batch with actor `owner`, the proposal is `applied` with `appliedBatchId`; given a step that became invalid for another reason than a lock, then nothing applies and the answer is 409 with the new preview.
- AC-O-46. Given a proposal whose step touches a locked target, then the owner's apply succeeds and the preview marked the lock.
- AC-O-47. Given a rejected proposal, then it is `rejected` and nothing changes.

### 11.6 Screen

- AC-O-48. Given folders and subjects, then the list shows folders with counts and "Fora de pasta", collapsing a folder hides its subjects, and the state persists in the tab.
- AC-O-49. Given the owner merges one subject into another from the screen with two events unchecked in the preview, then the apply moves the rest, the source is not tombstoned, and the screen says so; given none unchecked, then the source becomes a tombstone and an Undo toast stays for `panel.undoToastSeconds`, and tapping it restores the previous state.
- AC-O-50. Given the assistant merges two subjects while the screen is open, then the toast with Undo appears from the bus event, and the list updates.
- AC-O-51. Given a link to a tombstone, then the screen opens the destination with a notice.
- AC-O-52. Given a blocked undo in the history, then the screen shows which later change must be undone first.
- AC-O-53. Given the screen on a Pixel 7 viewport with touch emulation, then every action of this section is reachable, targets are at least 44 px, and with reduced motion no animation runs. (Browser test with Playwright.)

### 11.7 Duty (phase 2)

- AC-O-54. Given the panel is down, when the owner writes to the assistant, then the turn still receives the duty instruction (the persona section) and the block is one line saying the panel is unavailable.
- AC-O-55. Given the persona text, then it contains the method (read, compare, preview, apply with reason, tell, propose when unsure) in the catalog keys `duty.persona.*` for en-US and pt-BR with key and placeholder parity, and the pt-BR text is not an untranslated copy.
- AC-O-56. Given the MCP server initialization, then the instructions include the panel paragraph.
- AC-O-57. Given a week of use (a fixture of turns with `panelWriteCalls` and classifier corrections), then `GET /api/health/duty` returns the turns with a panel write, the corrections and the rate per week, and the health screen shows them.
- AC-O-58. Given a turn that calls a panel write tool, then the run is not tainted and the next message resumes the same session; given a turn that calls a panel read tool, then the run is tainted as today.
- AC-O-59. Given the persona section changes, then the stored persona version number rises (a fingerprint test fails when the text changes without the version) and the next turn starts a new session once.

### 11.8 Settings (phase 2)

- AC-O-60. Given "turns per hour" at 20, when the owner sets 10, then it applies at once without a code and the history shows 20 to 10 with `confirmedWithCode` false; when the owner then sets 40, then nothing changes until a valid code is confirmed, and after it the value is 40 and the history says confirmed with code.
- AC-O-61. Given a change that mixes a tightening and a loosening, then the tightening is applied at once, the loosening is held with a `confirmationId`, and a wrong code leaves the held change unapplied with `attemptsLeft` decreased; given an expired confirmation, then 410; given the gate's attempt limit reached, then further attempts are refused as the gate does today.
- AC-O-62. Given the daily dollar limit off, then a day with an estimated cost above 5 does not block the assistant, and 21 turns in an hour still block; given the limit turned on at 1 and the estimate above it, then it blocks.
- AC-O-63. Given the assistant (actor `assistant`, `session` or `mcp`) calls `assistantConfigPropose`, `assistantConfigConfirm` or the HTTP route with the agent token, then it is refused, and no MCP tool exposes them.
- AC-O-64. Given the configuration file edited by hand and reloaded, then the existing behavior (tightening applied, loosening waiting for the code) still works unchanged.
- AC-O-65. Given two changes at the same time with the same `expectedVersion`, then the second is `version_conflict`.
- AC-O-66. Given a loosening confirmed with a code, then the approved configuration snapshot is updated and the code appears in no log, no history row and no database document.
- AC-O-67. Given each key of section 10.3, then a test classifies the direction of change as tighter, neutral or looser as listed, and for each setting with a range, values outside the range are rejected.
- AC-O-68. Given the Read only section, then it lists send policy, gate, shell access, accounts, permission mode, tool tiers and web channel state, and none of them can be edited from the screen or the routes.
- AC-O-69. Given account usage above `assistant.alerts.planUsagePercent`, then an informational notice is raised and nothing is blocked; given the alert off, then none.
- AC-O-70. Given a new installation with a subscription login, then setup writes the daily dollar limit as off; with an API-key login, as 5; given an existing configuration without the key, then the effective value stays 5.

### 11.9 Contract and packages

- AC-O-71. Given the contracts package, then every new schema (group, change, batch step, proposal, tool inputs, API bodies, settings) round-trips in tests and a JSON snapshot of the schemas fails on an incompatible change.
- AC-O-72. Given the root architecture test, then it refuses an import of the panel by the assistant, an import of `src/` of the assistant by the panel, and a dependency of the contracts other than zod.
- AC-O-73. Given the health answer, then it contains `contractVersion`.

## 12. Definitions added by this specification

This specification fixes the following details so that every implementation part shares one contract: the exact HTTP routes (`/api/organize/*`, `/api/groups`, `/api/changes`, `/api/proposals`, `/api/settings*`, `/api/health/duty`); the list of change operations; the shape of the batch, of `{ ref }` and of the preview; the error codes and details; the `version` semantics; the `X-Panel-Actor` header; the dependency rule of undo; the proposal states and limit; the palette; the similarity signals; the corrections metric; the settings routes, their bodies and the assistant RPC names.

## 13. Decisions taken while implementing

These points were ambiguous or wrong in the first version of this specification. The code follows them, and each one has a test or is a documented behavior.

1. **Locks.** `locked` is returned with the target only (`targetKind`, `targetId`), never a reason. Lock and unlock, and reactivating a folder, are recorded as `subject_edit` and `group_edit` with `fields` `["locked"]` or `["state"]`, because the operation enum has no lock operation; they are the owner's, so they never count for S-09. Repointing a tombstone is a forced effect of S-05 and is allowed on a locked tombstone (recorded with `causedBy`).
2. **Reason.** `wa_panel_post` and `wa_panel_resolve` by the assistant carry no reason (their change rows have `reason` null and do not count for S-09). `wa_panel_undo` by the assistant or a session requires a `reason`; the schema leaves it optional and the server enforces it.
3. **Authority labels.** `assistant` and `session` are authorship labels, not a security boundary: both use the same agent token. Undo compares the recorded label, so a session cannot undo the assistant's change and the other way round.
4. **Subject states.** A merged or archived subject refuses rename, edit, move and session link with `subject_not_live`; a destination that does not exist is `destination_invalid`; a write that changes nothing is `no_change` (422) instead of a silent 200. A folder counts only live subjects (open or closed) for S-12.
5. **S-09 serialization.** Every step of the assistant or a session touches a single guard document (`organize_guards`, id `agent-steps`; and `proposals` for the pending-proposal limit) inside the transaction, so concurrent transactions conflict and recount. Steps that decide from a document they only read touch it with a hidden `touchEpoch` so that archiving a folder and moving a subject into it cannot both commit.
6. **Classifier.** The classifier writes through the same engine with actor `classifier`: a locked subject is skipped and counted, an archived subject is not used, a tombstone is followed, creating a subject writes a `subject_create` row, assigning events writes none. It keeps its existing ability to retitle a pending item and to resolve and reopen one, now with a locked target skipped, a change row and `titleBy: classifier`; section 2 is amended to allow `pending_rename`, `pending_resolve` and `pending_reopen` by the classifier.
7. **Title author.** Subject, folder and pending item carry `titleBy` (the actor that last wrote the title; absent means the creator). The assistant reads a title as verified only when the owner wrote it last, for subjects, pending items and folder names, in tool answers and in the prompt block.
8. **S-16.** The assistant's tools answer a write with a reduced receipt (ids, numbers, states). The HTTP routes the assistant calls may return the stored record; the tool adapter reduces it.
9. **Undo.** Routes are `POST /api/organize/undo` and `GET /api/changes/:id/undo-preview` (the contract's). Undoing a `subject_redirect` into an archived folder is refused with `group_archived`; undoing a `subject_create` whose subject received events and has no own change is refused with `tombstone_not_empty`. Undo counts for no limit.
10. **Proposals.** `POST /api/proposals` answers `{ proposal }`; the tool `wa_panel_propose` answers `{ proposalId, preview }`. An applied proposal records `skippedSteps`. Unchecking a step whose result a later step uses is `invalid_input` naming the dependent step.
11. **Settings.** `GET /api/settings/panel` answers the panel's own values (the undo notice time) without asking the assistant. `assistantConfigGet` may carry `readOnly`: only states and counts with a closed vocabulary. `GET /api/changes` accepts `changeId`.
12. **Approval deadline.** The key `assistant.approvals.ttlSec` is the one that counts (default 600). Before this work the service read an older `ttlMinutes` (default 60) and ignored `ttlSec`; a file that has only `ttlMinutes` keeps its deadline, a file with neither now gets 600 s instead of 60 minutes.
13. **Counts.** Section 11 has 73 criteria: AC-O-71 to 73 are in 11.9.
14. **Known limit.** The classifier inserts events outside a transaction, so an event can land in a source that a concurrent redirect just turned into a tombstone; the next read follows the tombstone and no data is lost.
