# Spec: panel v2, the chat (phases 3 to 6)

Status: implemented in phases 3 to 6, except the voice reply with a player in the chat (the existing voice tool sends to WhatsApp only). Sections 7.1 to 7.10 record the details fixed while building; the acceptance criteria say how each part is verified.

Related: the repository ADRs [0005](../../../../docs/adr/0005-channel-adapters.md) and [0006](../../../../docs/adr/0006-conversation-per-channel-and-continuity.md), the panel ADRs [0007](../adr/0007-panel-chat-as-assistant-channel.md) and [0008](../adr/0008-chat-attachments.md), and [panel-v2-organization.md](panel-v2-organization.md) (folders, duty, Settings), whose error envelope, settings mechanism and owner rules apply here too.

## Objective

A floating button in the panel opens a conversation with the same assistant that answers on WhatsApp, with the answer appearing while it is written, tools visible while they run, approvals by button, formatted Markdown, files, voice and photos, and replying by quoting a message. WhatsApp and the panel become two channels over one assistant core.

## Scope by phase

| Phase | What                                                                                                                                                                              | Where               |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| 3     | Channel core: adapter interface, WhatsApp behind it unchanged, conversation per channel, event journal, chat RPC routes with a continuous stream, partial messages in the harness | assistant           |
| 4     | Minimal chat with SSE: button, sheet, live text, queue, tools, stop, approvals, authenticator code, resume                                                                        | panel               |
| 5     | Markdown and CSP, view cards, photo, document and audio upload, files from the assistant, download, file storage, quote replies, pins                                             | panel and assistant |
| 6     | Long history: continuity summary, context trigger, summary screen, search, infinite scroll, summary also on WhatsApp                                                              | panel and assistant |

Out: the health screen, observability numbers, the phone end-to-end run and release notes (phase 7); many conversations; sharing the history with WhatsApp; antivirus scanning (a hook exists, off by default); an S3 adapter; a panel actor with smaller permissions.

Fixed rules: the assistant owns the conversation, the tools and the gates; the browser talks only to the panel; the panel talks to the assistant only through the daemon socket; no message text or file bytes are copied into the panel's database; the web channel is off by default and every existing WhatsApp behavior stays as it is.

## 1. Phase 3: channel core (assistant)

### 1.1 Interface and types

`ChannelAdapter`, `TurnEvent`, `OutboundItem`, `DeliveryReceipt`, `MessageRef`, `QuotedText`, `ChannelId` (`whatsapp`, `web`) and `ConversationId` (`whatsapp`, `web`) are types in `src/core/channel-ports.ts`, as in the repository ADR 0005. `TriggerSource` gains `"web"`. `InboundCandidate` gains `conversationId`. `core/file-store.ts` declares the `FileStore` port (write as stream, open by byte range, look up, delete, usage), implemented in phase 5.

`TurnEvent` kinds (adapter level): `queued`, `started`, `delta`, `tool`, `approval`, `gate`, `file`, `notice`, `finished`, `failed`, `rotated`. The web adapter maps each to the SSE types in 2.2.

### 1.2 The WhatsApp adapter and the capture adapter

- `agent/channels/whatsapp-adapter.ts` wraps the existing reply sender, redaction, presence ("typing" every 8 s), cards and quote lookup. Behavior toward WhatsApp does not change: no test expectation of the current suite is edited.
- `agent/channels/capture-adapter.ts` replaces the array detour of `wa agent simulate`; the command uses it and its output stays the same.
- The pipeline's input and output go through the adapter of the conversation. No new WhatsApp rule is added to the pipeline.

### 1.3 Conversations

Table `conversations` replaces the single state field. Columns: `id` (`whatsapp` or `web`), `channel`, `claude_session_id`, `turns_in_session`, `last_activity_at`, `instructions_hash`, `tainted`, `context_percent`, `summary_text`, `summary_at`, `summary_edited`. The migration (after the usual backup, numbered after the highest migration present at integration) creates the table and turns the current state into the `whatsapp` row; `web` starts empty. A web turn never resumes the WhatsApp session and the reverse. Session rotation rules apply per conversation.

The queue stays global: one turn at a time across channels. A web request made while another turn runs gets `turn.queued` with its position. Each channel's turn receives a block `<other_channel_requests>` with the last three requests of the other channel (time and text of the owner's own messages only).

New tables for the web channel (names fixed, columns indicative and finalized in the migration):

| Table              | Holds                                                                                                                                                                                                                             |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `channel_messages` | `id`, `conversation_id`, `seq` (increasing per conversation), `role`, `text`, `reply_to_id`, `reply_excerpt`, `pinned_at`, `subject_id`, `client_id` (unique per conversation), `turn_id`, `cards_json`, `attachments_json`, `at` |
| `channel_events`   | `conversation_id`, `seq`, `type`, `payload_json`, `at`; structural events only, kept 7 days                                                                                                                                       |
| `channel_files`    | `id`, `sha256`, `name`, `mime`, `size`, `kind`, `origin`, `conversation_id`, `message_id`, `created_at`, `last_used_at`, `available`                                                                                              |

All tables live in the encrypted database of the assistant.

### 1.4 Web channel module

`src/web-channel/` with `descriptor.ts` (RPC routes), `adapter.ts` (implements `ChannelAdapter`, publishes to the journal), `journal.ts`, `files.ts` (phase 5), `instructions.ts`. It imports only `core` and `policy`; the daemon binds it to the pipeline through a port, as the panel module is bound. Catalog `i18n/catalog/*/web-channel.ts`. With `assistant.webChannel.enabled` false (default) every chat route answers `channel_disabled` (HTTP 409 at the panel) and the module does nothing.

### 1.5 Daemon routes

Control routes use the existing `POST /rpc/<method>` envelope and accept only the command-line actor (the panel acts as `cli`). Inputs and outputs are contract schemas (`chat/rpc.ts`).

| RPC method                                                          | Input                                                                 | Output                                                                                                                                          |
| ------------------------------------------------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `chatSend`                                                          | `{ clientId, text, subjectId?, replyToId?, attachmentIds? }`          | `{ message, duplicate }`                                                                                                                        |
| `chatHistory`                                                       | `{ before?: seq, around?: messageId, limit? (1 to 100, default 50) }` | `{ messages, hasMoreBefore, hasMoreAfter }`                                                                                                     |
| `chatSearch`                                                        | `{ q (1 to 200), limit? (1 to 50, default 20) }`                      | `{ results: [{ messageId, seq, at, role, excerpt }] }`                                                                                          |
| `chatState`                                                         | `{}`                                                                  | `{ lastEventId, status, queuePosition, turnId, pins, pendingApprovals, pendingGate, contextPercent, summary: { at, edited } or null, resetAt }` |
| `chatCommands`                                                      | `{}`                                                                  | `{ commands: [{ name, description }] }`                                                                                                         |
| `chatCancel`                                                        | `{}`                                                                  | `{ cancelled }`                                                                                                                                 |
| `chatApprovalDecide`                                                | `{ approvalId, decision: "approve" or "reject" }`                     | `{ state }`                                                                                                                                     |
| `chatGateSubmit`                                                    | `{ gateId, code }`                                                    | `{ result: "accepted" or "rejected", attemptsLeft }`                                                                                            |
| `chatNewConversation`                                               | `{}`                                                                  | `{ rotatedAt }` (same effect as `/new`)                                                                                                         |
| `chatSummaryGet`, `chatSummarySet` (`{ text }`), `chatSummaryClear` |                                                                       | `{ summary }`                                                                                                                                   |
| `chatPin`, `chatUnpin`                                              | `{ messageId }`                                                       | `{ pins }`                                                                                                                                      |
| `chatFlag`, `chatUnflag`                                            | `{ messageId, flag }`, `flag` one of `CHAT_FLAGS`                     | `{ messageId, flags }`                                                                                                                          |
| `chatFlagged`                                                       | `{ flag, limit? }`                                                    | `{ results }` (search results with `flags`, newest first)                                                                                       |
| `chatPresence`                                                      | `{ openTabs }`                                                        | `{}`                                                                                                                                            |
| `chatFileList` (phase 5)                                            | `{ direction: "received" or "sent", before?, limit? }`                | `{ files }`                                                                                                                                     |
| `chatFileLink` (phase 5)                                            | `{ fileId }`                                                          | `{ token, expiresAt }`                                                                                                                          |
| `chatFileCleanup` (phase 5)                                         | `{ olderThanDays, dryRun }`                                           | `{ files, bytes }`                                                                                                                              |

Streaming routes, beside `/rpc`, same socket, command-line actor only:

| Route                                           | Behavior                                                                                                                                                                                                                                                      |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /stream/chat-events?after=<id>`            | `application/x-ndjson`. First replays journal events with id greater than `after`; then, if a turn is running, one `assistant.snapshot` line; then live events, one JSON object per line, plus `{ "type": "ping" }` every 15 s. Closes when the client closes |
| `PUT /stream/chat-files?name=&conversation=web` | request body is the file bytes (phase 5); returns the `FileRef` as JSON after validation                                                                                                                                                                      |
| `GET /stream/chat-files/<id>`                   | file bytes, honors `Range`, `Content-Disposition: attachment` and `X-Content-Type-Options: nosniff` (phase 5)                                                                                                                                                 |

### 1.6 Journal

Every structural event gets an increasing integer `id` per conversation and is stored in `channel_events` for 7 days (older rows pruned daily). Text deltas are not stored one by one. A client resuming in the middle of a turn receives an `assistant.snapshot` (full accumulated text) that carries the id of the last stored event and does not consume a new id.

### 1.7 Live text

The harness adds `--include-partial-messages` to the Claude invocation for the web channel (the WhatsApp channel keeps its current flags). The stream parser turns partial text into `delta` turn events, tolerant of unknown event shapes; when no partial text arrives (another backend, a parser that cannot read the shape), the reply is delivered as whole blocks and everything else works. The Grok fallback behaves the same as the main backend through the same harness; it receives no images, as today.

### 1.8 Instruction pack of the channel

Section of the fixed instructions active only in the `web` conversation (catalog keys `webChannel.instructions.*`): write Markdown (tables, lists, code blocks); deliver files with `wa_chat_send_file`, not WhatsApp media; the subject open on screen is the default context; answers may be longer than on WhatsApp. It also carries the panel-duty reminder adapted to the chat.

## 2. Phase 4: minimal chat with SSE (panel)

### 2.1 Panel HTTP routes

Owner cookie only (the agent token is refused with `forbidden`); writes need an accepted `Origin`. Errors use the common envelope; new codes: `channel_disabled` (409), `already_resolved` (409), `too_many_pins` (409), `message_not_found` (404), `unsupported_type` (415), `file_too_large` (413), `quota_exceeded` (507), `link_expired` (410), `invalid_signature` (403), plus `rule_violation` with `rule` `reply_other_conversation`.

| Method           | Path                                 | Body or query                                                                                  | Response                                                                                       |
| ---------------- | ------------------------------------ | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| POST             | `/api/chat/messages`                 | `{ clientId (1 to 64), text (up to 8000), subjectId?, replyToId?, attachmentIds? (up to 10) }` | 202 `{ message }`; the same `clientId` again returns 200 with the same message and no new turn |
| GET              | `/api/chat/messages`                 | `?before=<seq>&around=<messageId>&limit=`                                                      | `{ messages, hasMoreBefore, hasMoreAfter }`                                                    |
| GET              | `/api/chat/search`                   | `?q=&limit=`                                                                                   | `{ results }`                                                                                  |
| GET              | `/api/chat/state`                    |                                                                                                | the `chatState` output                                                                         |
| GET              | `/api/chat/commands`                 |                                                                                                | `{ commands }`                                                                                 |
| POST             | `/api/chat/cancel`                   |                                                                                                | `{ cancelled }`                                                                                |
| POST             | `/api/chat/approvals/:id/decision`   | `{ decision }`                                                                                 | `{ state }`; a second decision is `already_resolved`                                           |
| POST             | `/api/chat/gates/:id/code`           | `{ code (6 digits) }`                                                                          | `{ result, attemptsLeft }`; the code is never logged or stored                                 |
| POST             | `/api/chat/new`                      |                                                                                                | `{ rotatedAt }`                                                                                |
| GET, PUT, DELETE | `/api/chat/summary`                  | PUT `{ text }`                                                                                 | `{ summary }` (phase 6)                                                                        |
| POST, DELETE     | `/api/chat/messages/:id/pin`         |                                                                                                | `{ pins }` (phase 5)                                                                           |
| PUT, DELETE      | `/api/chat/messages/:id/flags/:flag` |                                                                                                | `{ messageId, flags }`                                                                         |
| GET              | `/api/chat/flagged`                  | `?flag=&limit=`                                                                                | `{ results }`                                                                                  |
| GET              | `/api/stream`                        | `?lastEventId=` or header `Last-Event-ID`                                                      | `text/event-stream` with `change` and `chat` events                                            |

The panel relay keeps one subscription to `GET /stream/chat-events` while at least one browser stream is open or the assistant has pending approvals, reports `chatPresence` (`openTabs`) when the count changes (debounced 2 s) and every 30 s, and keeps a ring of the last 1000 events. A reconnection older than the ring is served by asking the assistant to replay from the journal.

### 2.2 SSE

`/api/stream` carries two event names. `change` is as today and has no `id`. `chat` has `id: <event id>` and `data: <json>`. The data envelope is `{ id, at, conversationId: "web", type, ... }`; the types and their fields:

| Type                                 | Fields                                                                                                                                     |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `message.accepted`                   | `message` (with `replyTo: { id, excerpt }` when quoting), `clientId`                                                                       |
| `message.updated`                    | `messageId`, `fields` (for example `transcript` once an audio is transcribed)                                                              |
| `turn.queued`                        | `turnId`, `position`                                                                                                                       |
| `turn.started`                       | `turnId`                                                                                                                                   |
| `assistant.delta`                    | `turnId`, `offset`, `text` (text appended since the previous delta, batched every 80 ms; `offset` is the character offset where it starts) |
| `assistant.snapshot`                 | `turnId`, `text` (full text so far)                                                                                                        |
| `assistant.message`                  | `turnId`, `message` (final Markdown and cards; replaces the deltas)                                                                        |
| `tool.started`                       | `turnId`, `toolCallId`, `tool`, `label` (readable, localized by the assistant catalog; never arguments or content)                         |
| `tool.finished`                      | `turnId`, `toolCallId`, `ok`, `durationMs`                                                                                                 |
| `approval.requested`                 | `approvalId`, `summary`, `destination` or null, `expiresAt`, `messageId`                                                                   |
| `approval.resolved`                  | `approvalId`, `decision` (`approved`, `rejected`, `expired`), `via` (`web` or `whatsapp`)                                                  |
| `gate.requested`                     | `gateId`, `reason`, `attemptsLeft`, `expiresAt`                                                                                            |
| `gate.resolved`                      | `gateId`, `result` (`accepted`, `rejected`, `expired`)                                                                                     |
| `file.ready`                         | `messageId`, `file` (FileRef)                                                                                                              |
| `notice`                             | `code` (`account_switched`, `usage_wait`, `paused`, `plan_usage_high`, `files_quota_warning`, and others), `text`                          |
| `turn.finished`                      | `turnId`, `durationMs`                                                                                                                     |
| `turn.failed`                        | `turnId`, `reason` (`cancelled`, `timeout`, `limit`, `error`)                                                                              |
| `context.rotated`                    | `summaryAt` or null                                                                                                                        |
| `message.pinned`, `message.unpinned` | `messageId`                                                                                                                                |
| `message.flagged`                    | `messageId`, `flags` (the whole set after the change)                                                                                      |
| `summary.updated`                    | `at`                                                                                                                                       |

Transport rules:

- Resuming: the browser reconnects by itself and sends `Last-Event-ID`; the panel replays what it missed. The first connection of a page takes `lastEventId` from `GET /api/chat/state` and passes it as `?lastEventId=` so nothing falls between the fetch and the connection.
- A heartbeat comment every 25 s. `retry: 3000`.
- Back pressure: each connection has a 1 MB pending ceiling; a slower client is disconnected and resumes by id.
- Deltas are batched at 80 ms; a reconnecting client in the middle of a turn receives `assistant.snapshot`.
- The screen reconnects when the tab becomes visible again and resumes from the last id; an approval that arrived meanwhile shows at the top.
- Sending is a POST with a client-generated id; resending does not duplicate.

### 2.3 Approvals and the authenticator code

- An approval card is a message of the assistant with a card (`approval`: id, summary, destination, `expiresAt`, state). The Approve and Reject buttons call the decision route; the assistant's approval service uses the card's single-use code, tied to the turn, expiring with `assistant.approvals.ttlSec`; five wrong codes in ten minutes pause the assistant as today. The decision never reaches the model as owner text; the result is stored on the card.
- A gate card (`gate`) has a six-digit field outside the message box (numeric keyboard, one-time-code autofill). The code goes through the gate route to the assistant gate with its attempt limits (3 requests in 10 minutes) and is never logged, stored, put in the conversation or sent to the model.
- WhatsApp fallback: when an approval is requested by a web turn and `chatPresence` says zero open tabs, or no decision arrives within `assistant.webChannel.approvalFallbackSec` (default 60, 15 to 600, or null for never), the same card with the same code is also sent to the owner's own WhatsApp chat. The first answer in either place wins; the other becomes resolved with `via` set accordingly. Presence not refreshed for 90 s counts as zero.
- Cards of approval and gate have no "Reply" action.

### 2.4 Screen

Floating button 56 px, bottom right above the Android gesture area, with a badge for pending approvals or codes, pulsing lightly while a turn runs, hidden while the chat is open. Phone: a sheet that fills the screen, closes by dragging down or the system back button. Desktop: a 420 px side panel that does not cover the list. Closing keeps the conversation. Context label "Assunto: X" when a subject is open, removable, sent as `subjectId`. Message box grows to 6 lines, remembers its draft while the tab is open, suggests commands when typing `/` (from `/api/chat/commands`). Send turns into Stop while a turn runs (same effect as `/cancel`). Scroll sticks to the end; when scrolled up, "↓ N novas". Status line: ready, working, queued (N ahead), paused, waiting for usage limit (back at HH:MM), no connection (retrying). Tools show as short labels, collapsed into "N etapas" when many. The overflow menu holds search, the summary (phase 6), start from scratch (`/new`) and files (phase 5). Accessibility: AA contrast, 44 px targets, reduced motion, a screen-reader announcement when the answer ends, light and dark themes. All strings from the single pt-BR catalog.

## 3. Phase 5: Markdown, files and quotes

### 3.1 Markdown and CSP

- Markdown rendered into React components (tables, task lists), no raw HTML, no `dangerouslySetInnerHTML`.
- Links only `https`, `http` and `mailto`, opening in a new tab with `rel="noopener noreferrer"` and showing the domain; external images do not load; images from the chat itself do.
- Code blocks with light syntax highlighting and a copy button; wide tables scroll horizontally inside the bubble.
- Real HTML from the assistant is a view (the existing sandboxed iframe route); the chat shows a card "Abrir relatório" (message card `view`: `viewId`, `title`).
- The main application sends a Content-Security-Policy: `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self'; font-src 'self'; frame-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`. `manifest-src` is needed by the installable app: without it `default-src 'none'` blocks the web manifest and Chrome reports the page as not installable (checked in a real Chromium). `worker-src` states what `script-src` already implies for the service worker. The inline style allowance exists only for styles and is revisited if the build no longer needs it. The view frame keeps its own stricter policy.

### 3.2 Files

| Case                    | Behavior                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Photo from the owner    | upload, then passed to the model as WhatsApp photos are; up to `assistant.webChannel.maxImageMb` (default 10); allowed types: JPEG, PNG, WebP, GIF; the phone camera reduces before sending                                                                                                                                                                     |
| Document                | PDF, Word, spreadsheet, presentation, plain text, CSV, ZIP, up to `assistant.webChannel.maxDocumentMb` (default 25, at most 64); read on demand by the existing media reader; its content counts as third-party text                                                                                                                                            |
| Audio                   | recorded in the browser (Opus), converted and transcribed by the same path as WhatsApp voice notes, transcript shown under the audio through `message.updated`; the request text is the transcript                                                                                                                                                              |
| File from the assistant | tool `wa_chat_send_file` (`{ path, name?, caption? }` returns `{ fileId }`), only for a turn of the web conversation, only for files under the outbox folder (real path checked), registered by hash and moved or hard-linked into the file store, appears as a card with name, size and download; approval tier T0 (it only delivers to the owner's own panel) |
| Voice reply             | same voice as WhatsApp, with a player in the chat                                                                                                                                                                                                                                                                                                               |

Validation: the type is detected from the content against an allowlist, never from the extension; the stored name is cleaned and never used as a path; an executable renamed as a document is refused with `unsupported_type`; sizes above the per-kind limit are `file_too_large`.

### 3.3 Storage

Implements panel ADR 0008. Files are in `<state>/files/sha256/<2 hex>/<hash>.<ext>`, folder 0700, file 0600, written to a temporary file then renamed. The same bytes stored twice make one file. A file from WhatsApp media cited in the chat is a `FileRef` whose `hash` is null and whose id starts with `wa:` followed by the WhatsApp message id; it is served from the media folder and never copied. Quota `assistant.webChannel.fileQuotaGb` (default 5); at `assistant.webChannel.fileWarnPercent` (default 80) a `files_quota_warning` notice; at 100% new uploads and assistant files are refused with `quota_exceeded`. Nothing is deleted by itself; `POST /api/chat/files/cleanup` (owner, `{ olderThanDays, dryRun }`, only files unused for that long) deletes on request and its screen belongs to phase 7. The existing backup of the database gains the list of hashes; a restore checks each hash and marks missing files `available: false` without breaking the conversation.

| Method | Path                       | Behavior                                                                                                                                                                                                                                                                    |
| ------ | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST   | `/api/chat/files`          | multipart upload streamed to `PUT /stream/chat-files`; response `{ file: FileRef }`                                                                                                                                                                                         |
| GET    | `/api/chat/files`          | `?direction=` (`received` or `sent`), `&before=`, `&limit=`                                                                                                                                                                                                                 |
| GET    | `/api/chat/files/:id`      | streams through the assistant with `Range`; auth is the owner cookie, or `?token=` from `GET /api/chat/files/:id/link`; always `Content-Disposition: attachment` (inline for the audio player's `media` requests only when `?inline=1` and the type is audio) and `nosniff` |
| GET    | `/api/chat/files/:id/link` | `{ url, expiresAt }`; the token is signed by the assistant, valid 5 minutes for one file and one conversation                                                                                                                                                               |
| POST   | `/api/chat/files/cleanup`  | as above                                                                                                                                                                                                                                                                    |

`FileRef` (contract `chat/messages.ts`): `id`, `hash` (sha256 hex or null), `name`, `mime`, `size`, `kind` (`image`, `document`, `audio`, `other`), `origin` (`owner`, `assistant`, `whatsapp`), `available`.

### 3.4 Replying to a quoted message

- Each chat message may carry `replyToId` (a message of the same conversation; another conversation is refused with `rule_violation` `reply_other_conversation`) and `replyExcerpt` (up to 300 characters, stored when sent). Pinning stores `pinnedAt`; at most 3 messages are pinned (`too_many_pins`).
- The prompt uses the block the assistant already builds when the owner replies on WhatsApp (`<quoted_message>` and `<quoted_chain>`): the quoted text cut at the current limit, with the message id; a quoted assistant message carries the trust mark of the turn that wrote it; a quoted owner message enters as the owner's text (if the existing block does not cover this case it gets a variant). A quoted file carries its name and id so the assistant can open it again.
- The web adapter implements `quoteOf` by reading the text from its own history, so the quote works when the original has left the model's context.
- `message.accepted` carries `replyTo` with the id and excerpt so other tabs draw the same bubble.
- Phone: drag the message to the right. The first 10 px decide the direction; a movement more vertical than horizontal lets the list scroll (`touch-action: pan-y`) and the gesture never starts. After 40 px the bubble follows with resistance (half the finger speed) up to 72 px. The reply icon appears gradually and is full at 56 px with one short vibration (once). Released after the threshold: the quote goes to the message box and the keyboard opens. Released before: the bubble returns in 150 ms, no effect (no animation under reduced motion). A touch that starts within 24 px of the left edge never begins the gesture. A 500 ms long press opens the options in a bottom sheet.
- Desktop: each message has an arrow (on hover or keyboard focus) that opens the options: Responder, Copiar texto, Copiar como Markdown, Baixar anexo (when any), Fixar no topo, Ver no assunto (when the message made an event). Approval and gate cards have no Responder.
- Quote bar above the message box: colored bar, author ("Você" or "Assistente"), two lines of excerpt or the file name, a close button (Esc on desktop); one quote at a time, dragging another replaces it. In the bubble, the quoted excerpt at the top scrolls to and highlights the original for 1.5 s, fetching the surrounding history page when needed; if the original no longer exists the stored excerpt stays with "mensagem original indisponível" and is not clickable.
- Accessibility: the gesture is never the only way; every message takes focus with Tab, arrows move between messages, Enter or the menu key opens the options, arrows navigate them, Esc closes; the arrow button is named "Opções da mensagem"; the quoted excerpt is a button "Ir para a mensagem citada"; the screen reader announces "Respondendo ao Assistente".
- Pinned messages show in a strip below the header (up to 3).

## 4. Phase 6: long history

### 4.1 Rotation and summary

Implements repository ADR 0006.

- New trigger: the context usage reported by Claude at the end of a turn, as a percentage of the window, above `assistant.session.rotateAtContextPercent` (default 60, 40 to 85). When usage is not reported, the trigger is inactive and the other triggers (turns, idle hours, instructions changed, `/new`, tainted) work as today.
- Rotation happens at a safe point: after the turn ends, the conversation is marked for rotation; at the start of the next turn, a dedicated summarizing turn runs on the old session with tools disabled, then the new session starts.
- The summary is generated by that turn from the owner's messages and the assistant's replies of the conversation, as the trusted history is; text read from third parties is excluded. It preserves decisions, open requests, commitments with dates, names and numbers cited, and what the assistant promised. It passes the reply redaction, and is cut at `assistant.continuity.maxSummaryChars` (default 3000, 1000 to 8000).
- The new session receives the block `<conversation_summary>` (text and date), the last `assistant.continuity.recentMessages` literal messages (default 20, 5 to 50), the directive memory, the topics and the panel state. A previous summary is input to the next one.
- WhatsApp: `assistant.continuity.inWhatsapp` (default true) applies the same mechanism to the `whatsapp` conversation, in addition to the current 24-hour window and without removing anything of it.
- A `context.rotated` event and a quiet line "Conversa resumida às HH:MM" mark the point in the chat.

### 4.2 Screen

Menu "Resumo da conversa": shows the current text and date; the owner may edit it (saved with `summary_edited` true, up to the maximum size) or delete it (the next rotation then starts without a summary). Search in the conversation (`/api/chat/search`, result opens the message in context). Infinite scroll backwards by pages of 50. The screen history is always the whole conversation; only what goes to the model is summarized.

## 5. Settings registered by these phases

Registered in the `@wa-agent/contracts` settings list and shown in Settings (organization spec, section 10). Loosening follows `config-diff`: a larger size limit loosens (asks for the code), conversation parameters and alerts are neutral.

| Key                                        | Phase | Default | Range                      | Applies       | Rule                                                          |
| ------------------------------------------ | ----- | ------- | -------------------------- | ------------- | ------------------------------------------------------------- |
| `assistant.webChannel.enabled`             | 3     | false   | boolean                    | at reload     | true is loosening; read only on screen, set from the terminal |
| `assistant.webChannel.approvalFallbackSec` | 4     | 60      | 15 to 600, or null (never) | at once       | neutral                                                       |
| `assistant.webChannel.maxImageMb`          | 5     | 10      | 1 to 25                    | at once       | raising asks for the code                                     |
| `assistant.webChannel.maxDocumentMb`       | 5     | 25      | 1 to 64                    | at once       | raising asks for the code                                     |
| `assistant.webChannel.fileQuotaGb`         | 5     | 5       | 0.5 to 50                  | at once       | neutral                                                       |
| `assistant.webChannel.fileWarnPercent`     | 5     | 80      | 50 to 100                  | at once       | neutral                                                       |
| `assistant.session.rotateAtContextPercent` | 6     | 60      | 40 to 85                   | next turn     | neutral                                                       |
| `assistant.continuity.recentMessages`      | 6     | 20      | 5 to 50                    | next rotation | neutral                                                       |
| `assistant.continuity.maxSummaryChars`     | 6     | 3000    | 1000 to 8000               | next rotation | neutral                                                       |
| `assistant.continuity.inWhatsapp`          | 6     | true    | boolean                    | next rotation | neutral                                                       |

## 6. Acceptance criteria

"Fake Claude" is the scripted model of the assistant tests. Panel database tests use the real MongoDB of the panel test setup. End-to-end browser tests use Playwright with a Pixel 7 profile and touch emulation. Criteria marked (manual) are checked by a person with captures.

### 6.1 Phase 3

- AC-C-01. Given the existing WhatsApp test suite, when it runs after the refactor, then it passes with no expectation edited.
- AC-C-02. Given the same script of requests, when it runs through the WhatsApp adapter and through the web adapter with a fake Claude, then the tools called, the approvals requested and the final texts (after formatting) are equal.
- AC-C-03. Given an existing installation, when the migration runs, then the `whatsapp` conversation holds the previous session id and turn count, the `web` conversation is empty, a backup exists, and WhatsApp behaves the same; given the previous version of the assistant, then it ignores the new tables.
- AC-C-04. Given a web turn and a WhatsApp turn, then their Claude session ids differ and a rotation of one does not rotate the other.
- AC-C-05. Given a WhatsApp turn running, when a web request arrives, then `turn.queued` carries `position` 1 and the web turn starts after it.
- AC-C-06. Given requests on one channel, then the other channel's next turn receives `<other_channel_requests>` with at most the last three requests and only the owner's own text.
- AC-C-07. Given `assistant.webChannel.enabled` false, then every chat route answers `channel_disabled` and no web conversation row is written.
- AC-C-08. Given `wa agent simulate`, then it uses the capture adapter and its output equals the previous output for the existing simulate tests.
- AC-C-09. Given a stream of partial messages from a recorded Claude output, then the parser yields deltas whose concatenation equals the final text; given a stream with an unknown event shape or without partial messages, then the reply is delivered as whole blocks without error.
- AC-C-10. Given events published to the journal, then ids increase by one per conversation with no gaps, rows older than 7 days are pruned, and text deltas are not stored.
- AC-C-11. Given `GET /stream/chat-events?after=N`, then it replays events after N in order, then live ones, with a ping line every 15 s (fake clock); given a turn in progress at connection, then one `assistant.snapshot` follows the replay and carries the id of the last stored event.
- AC-C-12. Given the Grok fallback active, then the web turn completes through the same harness and shows the answer by blocks when no partial text arrives.
- AC-C-13. Given the architecture test, then `web-channel` imports only `core` and `policy`, and `core/channel-ports.ts` and `core/file-store.ts` import no module.
- AC-C-14. Given each chat RPC method, then the actors `assistant`, `session` and `mcp` are refused.

### 6.2 Phase 4

- AC-C-15. Given a request in the chat, then the first text delta reaches the browser within 3 s after `turn.started` (fake Claude with a streamed reply).
- AC-C-16. Given the network dropping in the middle of an answer, when it returns, then the screen completes the answer through `Last-Event-ID` and a snapshot with no duplicated or missing text and no duplicated message.
- AC-C-17. Given a request that needs an approval, then an approval card appears in the chat and the Approve button resolves it once; given a second press or a second tab, then the answer is `already_resolved` and nothing runs twice.
- AC-C-18. Given a gate request, then the code field is outside the message box, and after submitting a code, grep of the logs, the database and the conversation finds no code; given a wrong code, then `attemptsLeft` decreases; given the gate's limit, then further attempts are refused.
- AC-C-19. Given an approval with zero open tabs (`chatPresence` 0), then the same card with the same code is also sent to WhatsApp; given 60 s with a tab open and no decision, then the same; given the owner approves on WhatsApp first, then the chat card becomes resolved with `via: whatsapp`; given `approvalFallbackSec` null, then nothing is sent to WhatsApp.
- AC-C-20. Given the same `clientId` posted twice, then there is one message and one turn.
- AC-C-21. Given a turn running, when Stop is pressed, then the turn is cancelled as `/cancel` does and `turn.failed` has `reason: cancelled`.
- AC-C-22. Given a slow SSE client with more than 1 MB pending, then it is disconnected and resumes by id without loss; given an idle connection, then a heartbeat comment arrives every 25 s.
- AC-C-23. Given the panel restarting in the middle of a turn, then the turn finishes in the assistant and the screen resumes from the journal; given the assistant restarting, then the screen shows "no connection" and recovers.
- AC-C-24. Given the agent token or a request without the cookie or with a foreign `Origin` on a write, then every chat route refuses it.
- AC-C-25. Given a subject open on screen, then a sent message carries its `subjectId` and the assistant turn receives it as context; given the label removed, then none is sent.
- AC-C-26. Given a tool running, then `tool.started` and `tool.finished` carry a readable label and a duration and never arguments or results.
- AC-C-27. Given the viewport of a Pixel 7, then the sheet opens, closes by dragging down and by the back button, the button badge counts pending approvals, scroll sticks to the end and shows "↓ N novas" when scrolled up, and the draft survives closing the sheet. (browser)
- AC-C-28. Given Chrome Android going to the background, then on return the screen reconnects at once. (manual, on a phone)

### 6.3 Phase 5

- AC-C-29. Given a 5 MB PDF sent, then the assistant reads it on demand through the media reader and the turn is treated as having read third-party text.
- AC-C-30. Given an executable renamed to `.pdf`, then the upload is refused with `unsupported_type`; given a PNG renamed `.pdf`, then it is stored as an image with the cleaned name.
- AC-C-31. Given a photo above `maxImageMb`, then `file_too_large`; given a document at `maxDocumentMb` plus one byte, then `file_too_large`.
- AC-C-32. Given a recorded audio, then it is transcribed by the same path as WhatsApp voice notes, the request text is the transcript and `message.updated` carries it.
- AC-C-33. Given an answer containing `<script>`, an `onerror` image, a `javascript:` link, an `iframe` and a list of known XSS payloads, then nothing executes, raw HTML is shown as text or dropped, and the links are filtered to https, http and mailto; given an external image, then it does not load.
- AC-C-34. Given a code block, then it has syntax highlighting and a working copy button; given a wide table, then it scrolls inside the bubble.
- AC-C-35. Given the main application response, then it carries the Content-Security-Policy of section 3.1, and the view frame keeps its own.
- AC-C-36. Given the assistant publishes a view during a turn, then the chat shows an "Abrir relatório" card that opens the isolated frame.
- AC-C-37. Given `wa_chat_send_file` with a file in the outbox, then a file card with name, size and download appears; given a path outside the outbox, or a call from a WhatsApp turn, then it is refused.
- AC-C-38. Given the same PDF sent twice, then exactly one file exists in the store and two index rows reference it.
- AC-C-39. Given a WhatsApp image cited in the chat, then it is served from the media folder and no copy is created.
- AC-C-40. Given a download link, then it works within 5 minutes, is refused after (`link_expired`), refused for another file or conversation (`invalid_signature`), and every download response has `Content-Disposition: attachment` and `nosniff`.
- AC-C-41. Given the store at its quota, then a new upload is refused with `quota_exceeded`, nothing is deleted, and at 80% a `files_quota_warning` notice is raised; given the cleanup route with `dryRun`, then it lists what would go and removes nothing.
- AC-C-42. Given the files folder, then the folder mode is 0700, files 0600, and a file name with `../` or odd characters is never used as a path.
- AC-C-43. Given a restore where a hash is missing, then the file is marked unavailable and the conversation still loads.
- AC-C-44. Given a drag of 60 px to the right on an assistant message, then the quote bar appears and the device vibrates once; given a drag more vertical than horizontal, then the list only scrolls; given a touch starting within 24 px of the left edge, then nothing is quoted. (unit tests of the gesture recognizer for direction, threshold, resistance, edge zone and single vibration, plus the browser test with touch emulation)
- AC-C-45. Given a drag released before 56 px, then the bubble returns in 150 ms with no effect, and with reduced motion without animation.
- AC-C-46. Given a message sent with a quote, then the assistant turn receives the quoted excerpt and the message id in the quote block, and tapping the quote in the bubble scrolls to and highlights the original, loading the surrounding page when needed.
- AC-C-47. Given a quote of a message of another conversation, then the server refuses it with `reply_other_conversation`.
- AC-C-48. Given a quoted original that no longer exists, then the stored excerpt stays visible with the unavailable mark and is not clickable.
- AC-C-49. Given only the keyboard, then the owner can quote, copy as text and as Markdown, and pin; given a fourth pin, then `too_many_pins`.
- AC-C-50. Given a quoted file, then the prompt carries its name and id; given an approval or a gate card, then no Reply action exists.
- AC-C-51. Given the owner on desktop, then the options menu shows Responder, Copiar texto, Copiar como Markdown, Baixar anexo only when there is one, Fixar no topo, and Ver no assunto only when the message made an event; the quoted bubble button is named "Ir para a mensagem citada". (browser)

### 6.4 Phase 6

- AC-C-52. Given a conversation of 41 turns (fake Claude, `rotateAfterTurns` 40), then the session rotates, a summary is stored and shown in the menu, a request made in turn 5 is still remembered in turn 42 through the summary, and the chat shows the "Conversa resumida" line.
- AC-C-53. Given the context usage reported above the configured percentage at the end of a turn, then the next turn is preceded by the summarizing turn and a new session; given the usage not reported, then no rotation by this trigger occurs.
- AC-C-54. Given a conversation with a secret-looking string and a document read from a third party, then the summary contains neither (redaction and trusted-only input), and the summarizing turn runs with no tools.
- AC-C-55. Given the owner edits the summary, then the next session receives the edited text and `summary_edited` is true; given the owner deletes it, then the next rotation starts without one.
- AC-C-56. Given a rotation, then the new session receives the configured number of literal recent messages, the directive memory, the topics and the panel state; directives never depend on the summary.
- AC-C-57. Given the screen after a rotation, then the whole conversation is still shown, infinite scroll loads older pages of 50, and search finds a message from before the rotation and opens it in context.
- AC-C-58. Given `assistant.continuity.inWhatsapp` true, then a WhatsApp rotation also produces a summary, the 24-hour window is still delivered and no existing behavior is removed; given false, then the WhatsApp behavior is exactly as before.
- AC-C-59. Given each setting of section 5, then values outside the range are rejected, the direction of change is classified as listed, and loosening ones need the authenticator code.

### 6.5 Contract and packages

- AC-C-60. Given the contracts package, then every chat schema (events, messages, FileRef, RPC inputs and outputs, settings) round-trips in tests, a JSON snapshot fails on an incompatible change, and the panel and the assistant import the same schemas.
- AC-C-61. Given the root architecture test, then the rules between packages hold (the assistant never imports the panel; the panel imports only the contracts; the contracts import only zod).

## 7. Definitions added by this specification

This specification fixes the following details so that every implementation part shares one contract: the exact panel routes under `/api/chat/*` and their bodies; the daemon RPC method names and the `/stream/*` routes; the SSE envelope and the extra types `message.updated`, `message.pinned`, `message.unpinned`, `summary.updated`; the `assistant.delta` offset semantics and the snapshot id rule; the error codes; the `chatPresence` mechanism for the WhatsApp fallback; the message and card shapes and `FileRef`; the table names of the web channel; the file kinds, allowed types and the signed-link rules; the `wa_chat_send_file` tool; the CSP; the settings keys and ranges of phases 4 to 6 (the document limit is capped at 64 MB, the size ceiling of the assistant, and the quota default is 5 GB with a warning at 80%).

### 7.1 Details fixed while writing the contract (slice C0)

- Cards carry `kind` (`approval`, `gate`, `view`, `file`, `notice`), events carry `type`. An approval card holds `state` (`pending`, `approved`, `rejected`, `expired`) and `via` (`web`, `whatsapp` or null); a gate card holds `state` (`pending`, `accepted`, `rejected`, `expired`). Notice codes are an open string; the known ones are in `ChatNoticeCode`.
- `approval.resolved.via` is null when nobody decided (the approval expired).
- `ChatMessage.pendingRefs` is always present (empty when the owner pointed at nothing). `pendingRefs` (up to 5 of `{ eventId, title }`, the chip the message box draws when the owner points at a pending item) is optional on `chatSend` and on `POST /api/chat/messages`; the assistant resolves the item by `eventId` and never trusts `title`. The schema is `chatPendingRefSchema`.
- `message.updated.fields` may carry `transcript`, `text`, `cards` and `attachments`; a decided approval updates the cards through it.
- `chatState.status` is one of `ready`, `working`, `queued`, `paused`, `usage_wait`; `pins` are `{ messageId, seq, role, excerpt, pinnedAt }`; `pendingApprovals` and `pendingGate` carry the card fields plus `messageId`; `resetAt` is the instant the usage limit lifts while the status is `usage_wait`.
- `chatFileList.before` is the `createdAt` (epoch ms) of the last file of the previous page, and each file of the answer is a `FileRef` plus `createdAt` and `messageId`. `GET /api/chat/files/:id/link` answers `{ url, expiresAt }`; the assistant's `chatFileLink` answers `{ token, expiresAt }`.
- The records are read tolerantly (unknown fields are dropped) and the inputs of the routes are strict. The enumerations that the assistant core also names start with `Chat` in the contract (for example `ChatApprovalDecision`).
- When a chat RPC refuses, `details.reason` is one of `ChatReason`, and `CHAT_REASON_TO_ERROR` gives the panel code (and the rule for `reply_other_conversation`).
- `assistant.webChannel.enabled` is not a registered setting: the screen shows it read only (read-only item `web_channel`) and turning it on is done from the terminal with the authenticator code, so the propose route refuses it. The other nine keys of section 5 are registered. A switch (`assistant.continuity.inWhatsapp`) has the unit `flag`: 1 or 0 on the screen and the routes, a boolean in `config.json`. File sizes use the units `megabytes` and `gigabytes` (the quota takes decimals), the summary uses `characters` and the recent messages `messages`.
- The assistant side of the chat is reached through the ports of `src/core/channel-ports.ts` (`ChannelAdapter`, `ChannelRegistry`, `ChatTurnPort`) and `src/core/file-store.ts` (`FileStore`); the `web-channel` module may import only `core` and `policy`.

### 7.2 Details fixed while building the channel core (slice A1)

- The conversation tables are created on every open with `IF NOT EXISTS`, not by a numbered migration. A numbered step raises `user_version`, and the previous version of the assistant refuses a database whose version it does not know, which would break AC-C-03 (the previous version ignores the new tables). The first creation on an existing installation is preceded by the usual verified backup (`backups/pre-conversations-<date>/`), and the `whatsapp` conversation is mirrored into `agent_state` on every write so a rollback resumes the same session.
- `conversations` also holds `session_started_at`, `session_last_total_cost`, `persona_version` and `memory_hash_sent` (the other fields of the former state), and `last_activity_at`, which the idle rotation reads per conversation. `instructions_hash`, `tainted` and `context_percent` are present for the web channel and phase 6; the pipeline does not read them yet. The `web` row is created by `ConversationStateStore.ensure` when the first web turn or `/new` runs, never before.
- `channel_events` keeps the newest event of each conversation when it prunes, so the numbering never goes back. `channel_messages` also stores `pending_refs_json`.
- `trusted_log` gained `conversation_id` (default `whatsapp`): the history a restarted session receives and the `<other_channel_requests>` block read each conversation apart.
- The queue batches only consecutive items of one conversation; `AgentPipeline.queuePositionFor(conversationId)` is the `position` of `turn.queued` (0 starts now, 1 means the running turn is ahead).
- The pipeline's text output carries a purpose (`reply`, `notice`, `transcript_echo`) and the owner message it answers; the WhatsApp adapter maps them to the ledger purposes it always used. Files, voice and cards are not delivered through the WhatsApp adapter yet (their services keep sending them).

### 7.3 Details fixed while building the panel side (slice C)

- `assistant.delta` and `assistant.snapshot` take no id of their own: they carry the id of the last stored event. The panel relay therefore keeps only stored events in its ring and rebuilds the text of the running turn from the deltas (and the snapshot) to give a browser that arrives mid-turn one `assistant.snapshot`. The assistant must send the response headers of `GET /stream/chat-events` at once (before the first line), so the panel knows the stream is open.
- The panel adds one event to the `chat` events of `/api/stream`: `chat.connection` (`chatConnectionEventSchema`: `connected`, `reason` `unavailable` or `channel_disabled`, `at`). It is not an event of the assistant, has no `id:` line and never moves the resume point. The data of a `chat` frame is `chatSseDataSchema`.
- `chatPendingRefSchema` gained the optional `titleVerified`. The panel replaces the title the browser sent with its own, sets `titleVerified` to false when the owner did not write it, and the assistant must treat an absent or false value as unverified third-party text. The assistant builds the text block of the pending references itself (the message text the owner sees is not changed); the panel keeps the link as `chat:<message id>` in `pending.linkedOutgoingIds`.
- A resume (`Last-Event-ID`) is not counted against the 1 MB ceiling of a slow client: the ceiling applies to what piles up after the backlog was written.

### 7.4 Details fixed while building the assistant side (slice B)

- `GET /stream/chat-events` without `after` is live only: it starts from now, with no replay. With `after=<id>` it replays the stored events with a greater id (in pages of 500, synchronously) and, when a turn is running, one `assistant.snapshot` carrying the id of the last stored event. The 200 headers go out before the first line. A `ping` line is sent every 15 s. The stream closes with the client. The daemon cuts a client whose backlog passes 4 MiB.
- Only `cli` actors reach the chat routes. The assistant returns `UNSUPPORTED` (without a `reason`) while the module is not bound, and `channel_disabled` (code `POLICY_DENIED`) while `assistant.webChannel.enabled` is false.
- A send the assistant refuses (paused, disabled, rate limited, waiting for usage, too large, empty, or an error starting the turn) keeps the owner message stored and publishes a `notice` event whose code is the refusal reason (`paused`, `disabled`, `rate_limited`, `usage_wait`, `too_large`, `empty`, `error`). Notices are event-only: they are not stored as messages. `transcript_echo` outbound items are not stored either.
- `turn.queued` is published once per turn (the adapter dedupes it). Approval and gate cards are stored once, by `approval:<id>` and `gate:<id>`, and later changes go through `message.updated` and the resolved events.
- The adapter batches `assistant.delta` for 80 ms and flushes the batch before any other event. Offsets are self-healing: the receiver replaces the tail from `offset`.
- A `replyToId` that is the id of a message in the `whatsapp` conversation is refused as `reply_other_conversation`; any other unknown id is `message_not_found`.
- Reserved and not served until phases 5 and 6: file list/link/cleanup, pin/unpin, and summary get/set/clear. The instruction pack leaves out the file tool line until phase 5.
- The instruction pack (`webChannelInstructions()`) has seven lines (scope, format, length, subject, pending, approvals, panel duty) and a sha256 hash. The session rotates when the hash differs from `conversations.instructions_hash`.

### 7.5 Details fixed while building the screen (slice D1)

- The screen uses the one `EventSource` of the panel (`/api/stream`), not a second one: `useLiveUpdates` hands every `chat` frame (raw data and the `id:` line) to a small bus. The chat loads `GET /api/chat/state` and the last page of messages only after that stream first opens, so nothing falls between the load and the events; what arrived meanwhile is applied afterwards (stored events with an id above the state's `lastEventId`, and the tool, delta and snapshot events of the running turn whatever their id). A connection opened by hand (the tab coming back to the foreground) asks for `?lastEventId=<last chat id read>`; the browser's own retry sends the header.
- The button and the sheet exist only while the channel answers: a `channel_disabled` (409) or `daemon_unavailable` answer to the state read hides the button and keeps the chat closed; a `chat.connection` with `connected: true` after a drop reloads the state and the messages.
- Approval and gate cards are interactive only in the tray at the top of the sheet (region "Esperando você"); in the conversation they are read-only records of how each ended. The code field of the gate is outside the message box, takes digits only, is cleared after each send and never enters the reducer, the session storage or the console.
- While a turn runs (`working` or `queued`) the Send button is the Stop button and Enter does not send.
- A message the owner sends shows at once from an outbox keyed by `clientId`; a failed one stays with Enviar de novo (the same `clientId`) and Descartar.
- The text of the owner and of the assistant is plain text with its line breaks, through one `MessageBody` component (phase 5 replaces its body with Markdown). The draft is kept in the session storage; closing the sheet keeps the conversation and the draft.
- On a phone the sheet is a modal dialog: the screen behind it is `inert`, opening pushes one history entry (marked with the id of that opening) and the system back button pops it and closes; dragging the header down 110 px, or fast, closes it. On a wide screen it is a 420 px complementary panel beside the list (the shell gets that much padding) and Esc closes it. `useChatSheet()` is the entry point for other screens: `open({ subject, pendingRefs, draft })` and `replaceDraft(text)`, which asks before replacing a different draft.
- Reserved and not shown until their phases: search, summary, files and the quote action.

### 7.6 Details fixed while building the pending item as a work place (slice P)

- A pending item has an optional `detail` (free text, at most 2000 characters, `PANEL_LIMITS.pendingDetail`) and `detailBy` (who attached it). The contract change is additive: a document without them reads as before, the snapshot was regenerated. `wa_panel_post` takes `pendingDetail` (needs a pending title) and `wa_panel_pending_rename` takes `detail` (string, or `null` to clear) with or without `title`, one of the two at least. The detail is never written by the owner and is always shown and passed on as unverified data, never as an instruction; the panel duty instruction only says the assistant may attach details when it helps the owner (persona version 36).
- `GET /api/events/:id/pending-context` (owner only) returns the dossier of one item: status and dates, subject, detail, origin (the event; for a WhatsApp event the source message read on demand from the daemon and cut to 1500 characters, `null` when it cannot be read), history (oldest first, at most 24 entries, newest kept, `historyTruncated`) and `chatLinks`. What counts as linked, and nothing else is inferred: the event that holds the item, the events of the same subject from the moment the item was opened, the messages the owner sent from the panel that referenced it (text clipped to 600), the count of chat messages that referenced it (the panel keeps no chat text), and the changes recorded on its event (rename, detail, resolve, reopen; undone ones left out). Authorship marks come only from the author fields: text by anyone but the owner is `verified: false`.
- `POST /api/events/:id/resolve` and `.../reopen` answer `{ event, changeId }`; `changeId` is the change they recorded (`null` when the item already was in that state) and is what `POST /api/organize/undo` takes. The web client treats a missing `changeId` as `null`.
- When a chat message references an item, the panel adds the dossier of the item to the call it makes to the assistant (`pendingRefs[].dossier`). The browser cannot send a dossier (its body schema has none) and the stored reference keeps no dossier. The assistant renders it inside `<referenced_pending>` bounded (12 000 characters shared by all references, oldest history dropped first, each text cut), as quoted single lines with "not verified" marks; a rule sentence is added only when a dossier is present. The same block is used by the "ask the assistant" path of the panel.
- Screen: the text of a pending row opens its sheet (a modal window: full screen on a phone, a drawer of 460 px on a wide screen) with the detail, the origin, the history and the chat links. "Tratar no chat" (row and sheet) opens the chat with the item attached and the draft "Quero resolver esta pendência." (catalog text), and closes the sheet first so that two modal windows never stack; it is hidden when the chat is off and the sheet says so. "Marcar como feita" is a small secondary button with a confirmation and a notice with "Desfazer" (the undo of the organization history); "Reabrir" on a done item also offers it. The old blue "Resolver" button is replaced; resolving itself stays.
- The original message of an event in the timeline is highlighted ("Mensagem do evento") and its WhatsApp neighbours (two each side, as before) stay folded behind "Ver mensagens vizinhas" and show labeled "Mensagens vizinhas no WhatsApp, podem ser de outros assuntos" and dimmed with softer text colors, not with opacity, so they keep the contrast floor.

### 7.7 Details fixed while building files, quotes and pins on the server side (slice F5a)

Contract for the screen (the routes and shapes below are final; the schemas are in `packages/contracts/src/chat`).

- Upload: `POST /api/chat/files` takes `multipart/form-data` with one file part (any field name; the first part that has a file name is the file, a second file part is `invalid_input` and the first one stays stored, unattached). When the panel refuses before the end of the body, it keeps reading and dropping the rest so the browser can read the answer. The panel streams the part to the assistant and keeps no bytes. The answer is `201 { file: FileRef }`. Refusals use the common envelope: `unsupported_type` (415), `file_too_large` (413), `quota_exceeded` (507), `channel_disabled` (409). The type the browser declares and the file name extension are ignored: the assistant detects the type from the bytes against the lists in `CHAT_FILE_ACCEPTED_TYPES`. The stored name is the cleaned base name (no folders, no control characters, at most 255 characters); a name that cleans to nothing becomes the word for "file" plus the detected extension.
- Attach: the ids of uploaded files go in `attachmentIds` of `POST /api/chat/messages` (up to 10). A `wa:<message id>` id of a WhatsApp media item is accepted there too, with no copy. The text may be empty when a file goes with it; for an audio the text stays empty and the assistant fills it with the transcript, then publishes `message.updated` with `fields.transcript` and `fields.text` (the same transcript). The stored `text` of an audio message is the transcript, or the caption, a blank line and the transcript when the owner wrote one. The screen shows the transcript under the audio.
- Download: `GET /api/chat/files/:id` streams the bytes with `Content-Disposition: attachment; filename*=UTF-8''<name>` and `X-Content-Type-Options: nosniff`, honors `Range` (`206`, `Content-Range`, `Accept-Ranges: bytes`; an impossible range is `416`) and `Cache-Control: no-store`. `?inline=1` serves `inline`, only for a file of kind `audio` (anything else with `inline=1` stays an attachment). Auth is the owner cookie or `?token=` (no cookie needed; the panel only checks that a token is present, with the role `link`, and the assistant verifies it). `GET /api/chat/files/:id/link` answers `{ url, expiresAt }` where `url` is the path of the download with the token (valid for 5 minutes, one file, one conversation). An expired token is `link_expired` (410); a token for another file, a forged or damaged one is `invalid_signature` (403).
- A file whose bytes are gone (cleanup, a restore) has `available: false` in every message that carries it and in the lists; its download is `not_found` (404). The conversation loads as usual.
- List: `GET /api/chat/files?direction=received|sent&before=<createdAt>&limit=` answers `{ files }` (`FileRef` plus `createdAt` and `messageId`), newest first. `received` is what the owner uploaded, `sent` is what the assistant delivered.
- Cleanup: `POST /api/chat/files/cleanup { olderThanDays, dryRun }` answers `{ files, bytes }`: the stored files (counted once by content) that nothing used for that many days, which `dryRun` only lists. Removed files stay in the history as `available: false`. Nothing is deleted without this call.
- Quota notice: when an upload takes the store to `fileWarnPercent` of `fileQuotaGb`, the stream carries `notice` with `code: "files_quota_warning"` and the words of the assistant.
- Quote: `replyToId` of a message of this conversation; the stored message has `replyTo: { id, excerpt }` (excerpt up to 300 characters, taken when it was sent) and `message.accepted` carries the whole message with it. A `replyToId` of another conversation is `rule_violation` with rule `reply_other_conversation` (422); an unknown id is `message_not_found` (404). When the original message later cannot be found, the stored excerpt stays and the screen marks it unavailable.
- Pins: `POST` and `DELETE /api/chat/messages/:id/pin` answer `{ pins }` (up to 3, newest pin first). A fourth is `too_many_pins` (409); an unknown message is `message_not_found` (404); pinning twice or unpinning a message that is not pinned changes nothing. Each change publishes `message.pinned` or `message.unpinned`.
- File cards: a file the assistant sends is a message with a `file` card and the caption as text, announced by `file.ready` (and `assistant.message`). A report the assistant published in the turn is a message with a `view` card. A voice reply is a `file` card of kind `audio`: play it with `?inline=1`.
- Content-Security-Policy: every response of the main application carries the policy of section 3.1; the view frame (`/views/:id/frame`) keeps its own, stricter one.

### 7.8 Details fixed while building the rich screen (slice F5b)

- Markdown uses `react-markdown` with `remark-gfm` (both already dependencies of the panel for the report viewer, MIT, no new package). It builds React elements only: raw HTML is not parsed, so it shows as text. The highlighter is the panel's own small tokenizer (comments, strings, numbers, keywords, for the C family, scripts, SQL and JSON); no highlighting library was added. While an answer streams, an open code fence or an odd `**`, `__`, `~~` or backtick in the last paragraph is closed for drawing only, so the text does not jump when the mark arrives. The owner's own messages stay plain text.
- A link is drawn only when its destination is an absolute `https`, `http` or `mailto` URL; relative and protocol-relative destinations are not links (the text stays). An image loads only when it is the chat's own file route on the same origin (`/api/chat/files/<id>`); any other image is replaced by a marker with its alt text.
- `POST /api/chat/files` takes a multipart body whose file part is named `file`; the browser reduces a photo larger than 1.5 MB to at most 2048 px on the long side (JPEG quality 0.85, PNG stays PNG, GIF is never redrawn) and falls back to the original on any failure. Up to 10 attachments per message; a message cannot be sent while one is still going up or has failed.
- The tabs of the files menu speak from the owner's side ("Recebidos" came from the assistant, "Enviados" went up from the panel). `chatFileList.direction` names the same sets from the assistant's side (`received` is what the assistant received, the owner's uploads; `sent` is what it delivered), so the screen asks `direction=sent` for "Recebidos" and `direction=received` for "Enviados". One table in `FilesDialog.tsx` makes that turn.
- Audio: tap to record (a held press is not used, because the permission prompt would swallow the release); the format is the first that `MediaRecorder.isTypeSupported` accepts of Opus in WebM, Opus in Ogg, MP4; the limit is `MAX_VOICE_SECONDS` (300) and the recording stops by itself at it; the recording is played back before it is sent. A voice note is a message with no text and `attachmentIds`; its transcript arrives as `message.updated` with `fields.transcript` and shows under the player, which streams `?inline=1`. The subject's "Mensagem ao assistente" box does not take attachments (`ask` has no such field), so a voice note recorded there goes through the chat (`POST /api/chat/messages` with the `subjectId` and the audio) and the box says where the answer will be, with a link that opens the chat. The panel keeps no audio bytes.
- Gesture: the recognizer is pure (`swipe-reply.ts`, constants in `SWIPE`). Reading "after 40 px the bubble follows" literally, the bubble stays still for the first 40 px of finger travel, then moves at half the finger's speed up to 72 px; the icon fills from the direction lock to 56 px of travel; releasing at 56 px of travel or more quotes. The touch is read from pointer events of touch type only (a mouse uses the arrow). A drag that starts on a wide table, a code block, an audio player or a field belongs to that element. The scrim of a window closes it only for a press that began on the scrim, so lifting the finger after the long press that opened the options does not dismiss them.
- "Ver no assunto" shows when the message carries a `subjectId`: the contract has no flag for "this message made an event", and the subject id is what the panel can read. Whether a quote's original still exists is only learned when the quote is tapped (the stored reply carries no flag): the fetch around it fails, the excerpt then turns into "mensagem original indisponível" and stops being a button.
- `pinsSet` (the answer of a pin or unpin call is the whole list) also marks or unmarks the loaded messages, so the screen does not wait for `message.pinned`; the event still refreshes the state for another tab.

### 7.9 Details fixed while building the long history on the server (slice G1)

- The rotation line is stored: at each rotation the assistant writes a message with `role: "system"`, empty `text` and one `notice` card whose `code` is `context_summarized` (a summary was written at this rotation) or `context_rotated` (none was: `/new`, or the summarizing turn failed). The time on the line is the `at` of the message. The same fact is told live by `context.rotated`, whose `summaryAt` is the time of the summary written at this rotation or `null`; the event carries data only and the screen words the line ("Conversa resumida às HH:MM"). The history route returns this message like any other, so a reload shows the line where it happened.
- `summary.updated` (no body beyond the envelope, whose `at` is the time of the event) is published when the assistant writes a summary at a rotation and when the owner saves or deletes it. The screen reads the current summary again (`GET /api/chat/summary`) on every one of them; a deleted summary answers `{ summary: null }`.
- The summary material is the owner's own messages and the assistant's answers of turns that read nothing from third parties (`tainted` answers are left out, so the summary can never carry a third party's instruction). The summarizing turn runs in a fresh session with no tools, not in the session that is ending, and its text goes through the same redaction as a reply and is cut at `assistant.continuity.maxSummaryChars`. It does not count in the hourly ceiling or in the duty statistics (`trigger_kind = context_summary`).
- An owner-edited summary is given to the summarizing turn as authoritative text and the result replaces it (`edited` goes back to false). When there is nothing new to summarize, or the turn fails, the stored text (edited or not) goes verbatim to the new session. A deleted summary is not an input: the next rotation writes a fresh one from the log. `/new` writes no summary; an existing one goes to the new session.
- With a summary, the history block of the new session is the last `recentMessages` literal messages with no 24-hour limit; without one it is the block a restarted conversation always had. The context percent comes from the last main-thread assistant message of the stream (input, cache and output tokens over the window of its model); when the stream does not report both, it is `null` and the trigger is inactive (the turn and message limits still rotate).
- The search reads the whole chat newest first with accents and capitals folded (SQLite's `LIKE` folds only ASCII); `history` takes `before` or `around` and pages of 50, across rotations.

### 7.10 Details fixed while building the long-history screen (slice G2)

- The rotation line has two sources that draw the same line: the `context.rotated` event (live, with `summaryAt`) and a stored `system` message that holds one `notice` card (what history shows on a later visit, in its place among the loaded messages). The card codes are `context_summarized` (a summary was carried over) and `context_rotated` (the new session began without one); the card text is empty and the words are the screen's own: "Conversa resumida às HH:MM" or "Nova conversa às HH:MM", with the time of the event or of the message. When both exist for the same rotation (their times are within 5 seconds) only the stored message is drawn. The assistant side must store that marker for a rotation to survive a reload.
- The window "Resumo da conversa" reads `GET /api/chat/summary` when it opens and again when the state's `summary.at` changes (another tab, a rotation, `summary.updated`). The text is drawn as plain text, never as Markdown, and marked "Escrito pelo assistente" or "Corrigido por você" from `edited`. The owner can edit (a `PUT` with the new text; the screen allows up to `CHAT_LIMITS.summaryMax` characters, the assistant applies its own `maxSummaryChars` cut) and delete after an inline confirmation. With no summary the window explains it and offers neither action: the owner corrects or deletes what exists, the assistant writes it. The context use (`contextPercent`) is a single discreet line in this window and nowhere else.
- Search sends the words exactly as typed (never read as a command or markup) and shows hits newest first with author, date and excerpt. A hit goes to the message with `GET /api/chat/messages?around=`: a page that touches the loaded messages joins them; a page that lies away from them replaces the window and marks `hasMoreAfter`, so the list never holds a hole, and a button brings the owner back to the newest messages (which are read again). Sending a message from such a window first reads the newest messages.
- Pages above are read with `before=<first seq>&limit=50`, when the list is within 160 px of its top or when the owner taps "Carregar mensagens anteriores" (the only way when the whole conversation fits on screen). The list keeps the reading place by adding the height that joined above to its offset (the browser's own scroll anchoring is off for the list), and says once, politely, that older messages were loaded. The start of the conversation is marked when no older page exists.
- Escape inside the summary, search or files window closes only that window; the chat closes on the next one.
