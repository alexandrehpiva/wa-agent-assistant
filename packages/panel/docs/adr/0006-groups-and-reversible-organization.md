# 0006. Groups, and organization as small reversible steps

Date: 2026-12-13. Status: Accepted. See also the repository [ADR 0004](../../../../docs/adr/0004-monorepo-panel-and-contracts.md).

## Context

The panel shows subjects as a flat list. A subject has a title, a status, a state (open or closed), linked sessions and a pending count. Nothing sits above a subject, two subjects cannot be merged, a rename overwrites the title without a trace, and the assistant can only read, post a note or a pending item, resolve a pending item and publish views. Subjects should live inside folders (a level above, optional), and both the owner and the assistant should be able to create folders, move, rename, edit and merge subjects, with every change recorded and reversible.

Cases of organization differ: two subjects that are the same, two that only overlap, a subject whose work session is running, a title that only makes sense after joining. A single "merge" operation would have to foresee all of them and would be wrong in the ones it did not.

## Options considered

Name of the level: Folder, Epic, Project, Theme, Group, Area. "Epic" is a term for large work that ends, and the level also holds permanent areas. "Project" collides with the client and project the assistant already uses to choose a work session. "Theme" is a synonym of subject in the specification. "Group" collides with WhatsApp groups. Folder is understood for both kinds and collides with nothing.

Merging: (a) one server-side merge that decides everything; (b) small single-purpose tools (read, compare, move some events, link a session, edit a text, create a tombstone) that the caller chains; (c) only proposals that the owner applies.

Removal: delete subjects, or archive, close and redirect without losing anything.

## Decision

- Folder on screen (from the single text catalog), `group` in code and in the API. One level, optional. The word can be changed in one catalog line.
- Model: collection `groups` (title up to 80, description up to 600, color from a fixed palette, order, state `active|archived`, locked, creator, dates, version); subjects gain `groupId`, `locked`, `description`, `version` and the state `merged` with `mergedInto` (a tombstone that makes old links and assistant references keep working) plus `archived`; events gain `movedFrom`; collection `changes` records every write.
- Organization is a sequence of small tools. The assistant decides the strategy and chains the steps; the server enforces only simple safety and history rules and never judges merit: whether two subjects are the same, which title stays, how statuses combine, where each event goes, which session continues.
- The server guarantees: history of every write (actor, reason, before and after, batch), a mandatory reason for the assistant and sessions, a tombstone only over a subject with no events and no pending items and pointing at a live destination (tombstones pointing at a subject that becomes a tombstone are re-pointed, so there is never a chain), owner locks on subjects and folders that refuse writes by the assistant, sessions and the classifier, expected-version checks, all-or-nothing batches of up to 50 steps with a preview (`dryRun`), counts always recomputed by the server, an hourly limit of 60 steps for the assistant and sessions together (over it, only proposals to the owner), and undo.
- Nothing is deleted. Closing, archiving and tombstones cover every case without loss.
- The assistant may merge on its own when sure, with a notice and an undo; when unsure, the target is locked, or the hourly limit is reached, it sends a proposal ("Apply?" card with the preview) that the owner applies, refuses or edits.
- Undo: a change or a whole batch can be undone if no later change depends on it; the assistant and sessions undo only what they did; the owner undoes anything.
- The owner screen builds the same kind of batch (move all events, link sessions, create the tombstone), shows the preview with events that can be unchecked and a field for the final status, and offers Undo for 10 seconds after applying.
- The agent token gets access to the routes of these tools, always with the author recorded. In the assistant, panel reads and writes stay at the lowest approval tier because they touch only the panel and are reversible.

## Consequences

- Wrong merges are cheap: one tap undoes them, and locks protect what the owner does not want touched.
- More tools (21 new) mean more for the model to choose from. Mitigations: names grouped by prefix, a description that says when to use each one, the strategy taught in the fixed instructions (assistant ADR 0007), and scenarios exercised with the real model before the feature is used.
- The panel stores changes without message text, so it still holds no copy of WhatsApp content.
- Concurrent writers (owner screen, assistant, classifier) are handled by versions, not by locking the database.
- Deleting remains out of scope; revisit only if archives become a burden.
