# 0003. Ingest from the self chat, classify with an AI model without tools, keep message bodies in the assistant

Date: 2026-12-11. Status: accepted.

## Context

Everything that reaches the owner through the assistant lands in his self chat: his own requests and voice-note transcripts, the assistant's answers, session reports and questions, watch alerts, approval and code requests. Grouping that into subjects means reading natural language. The rule for this project is that deterministic code (regular expressions, word lists, per-case rules) must not interpret natural language; that belongs to the AI, and code only checks structure.

The self-chat text includes third-party content (quoted group messages, session output), so whatever reads it can be the target of prompt injection.

## Decision

- A follower long-polls the daemon (`waitForMessages` on the self chat, including the account's own messages) and persists the last `seq` in Mongo after each batch is stored. On first start it backfills a configurable window with `listMessages`.
- Messages are classified in batches by `claude -p` with no tools at all (`--tools ""`, `--strict-mcp-config`, `--setting-sources ""`, `--no-session-persistence`, `--permission-mode dontAsk`) and `--json-schema` for the output. The input carries the batch, the open subjects with their sessions, the open pending items and the assistant's topics as hints. Third-party text is wrapped and labelled as data. The worst an injection can do is mislabel or mis-summarise an event in the panel.
- The code validates the output structurally: known message seqs, existing subject and event ids, enum values, lengths. Anything invalid is dropped or the event goes to "Sem assunto"; nothing is guessed from the text.
- The panel stores the classification (subject, kind, short summary, sessions, pending item) and the message reference (`messageId`, `seq`), not the message body. The UI fetches the body on demand with `getMessageContext`.

## Reconciliation of pending items

Pending items go stale: the owner answers in the chat or in the panel, or the situation reverses. Keeping them right is the classifier's judgement too, so the code gives it the facts and checks only structure.

- The input has `mode` (`batch` or `review`), the open items with their opening time, the items finished in the last 48 hours (`recentlyDone`, so it can reopen) and `recentEvents`: the last six events of up to 15 subjects (those with an open or recently finished item first, then the most recently active ones), at most 120 events, each with the title and state of its pending item. Which subjects a batch touches is not known before classifying it, hence "most recently active".
- The output has `pendingChanges`: `resolve`, `reopen` or `retitle`, aimed at `{ eventId }` or `{ seq }` (the item opened by the message with that seq in the same batch). The earlier `items[].resolves` is gone; one mechanism instead of two. The changes are applied after the batch events are inserted, so `{ seq }` works.
- Structural checks: the event id must be in the list shown for that action (open for `resolve` and `retitle`, recently done for `reopen`), a `seq` must belong to an item of the batch that opened an item, `retitle` needs a title, and the item must still be in the state the action expects. The last check protects what the owner did in the panel while the classifier was running. Anything else is dropped and counted in the log. One change per item per answer.
- A review (`mode: review`, no messages) runs every `ingest.reviewIntervalMs` and after `ingest.reviewIdleMs` without messages when a batch came in since the last review. It is skipped when no item is open. A failure is recorded in `lastError` and the loop goes on; a later review that works clears it. A review holds the loop for as long as one classifier call, so messages wait that long.
- Closing is stamped `doneBy: classifier` and shown as "Resolvida automaticamente" with "Reabrir". The classifier can also reopen what the owner closed, only when what happened after it clearly shows the item is pending again.

## Consequences

- One model call per batch, billed to the owner's subscription like the assistant's own runs. Model, command, batch size and debounce are configuration.
- If the classifier is unavailable, messages wait and the cursor does not move past them; the panel shows the ingest error.
- Summaries are derived content and are stored; the owner can see and delete them like any other data.
