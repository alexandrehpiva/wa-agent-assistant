# 0007. The panel chat is a channel of the assistant, relayed by the panel

Date: 2026-12-13. Status: Accepted. Builds on [0001](0001-separate-repository-as-assistant-extension.md) and the repository [ADR 0005](../../../../docs/adr/0005-channel-adapters.md).

## Context

The message box of the panel sends a request to the assistant as a simulated owner message, and the answer appears only on WhatsApp. The owner wants a chat inside the panel with the same assistant: answer text appearing while it is written, tools visible while they run, approvals with a button, formatted Markdown, files, voice and photos, and replying by quoting a message.

The assistant must remain the only owner of the conversation, the tools and the safety gates. The panel must stay optional and must not make WhatsApp depend on it (0001).

## Options considered

1. The browser talks straight to the assistant. Rejected: the assistant has no web server and the panel is the only process that authenticates the owner for the browser.
2. The panel runs its own model session. Rejected: it duplicates the assistant and its safety rules.
3. The panel relays: the browser talks to the panel, the panel talks to the assistant through the local daemon socket, the assistant stays the single owner.

For messages: store the chat in the panel's MongoDB, or in the assistant's encrypted database. For transport: WebSocket, or server-sent events (SSE) that the panel already uses.

## Decision

- Option 3. The assistant publishes each turn event to a numbered journal (assistant ADR 0005); the panel reads that journal as a continuous stream on the daemon socket (one JSON line per event, same `DaemonPort` seam) and forwards it to the browser on the existing `/api/stream` connection, which now carries two event types: `change` (as today) and `chat`. One connection per tab.
- Chat messages and events are stored in the assistant's encrypted database, not in MongoDB. The panel keeps no copy of conversation text. A small ring of recent events in the relay serves reconnections between the browser and the panel.
- SSE, not WebSocket: it is unidirectional, already in use, resumable by `Last-Event-ID`, and survives the `tailscale serve` proxy with a heartbeat. Writes use ordinary POSTs with a client-generated id, so resending does not duplicate.
- Every event has an increasing id per conversation. On reconnect the browser sends `Last-Event-ID` and receives what it missed. Structural events are kept in the journal for 7 days; text deltas are not stored one by one: a reconnecting client in the middle of a turn receives an `assistant.snapshot` with the accumulated text. Deltas are batched every 80 ms. A connection with more than 1 MB pending is dropped and resumes by id. A comment line every 25 seconds keeps proxies open.
- Authentication is the owner cookie of ADR 0004 and 0005 of this folder (the agent token has no access to the chat). The panel acts toward the assistant as the command-line actor, as today; every chat route is narrow (send, approve with the card code, authenticator code, cancel, read) and goes through the same policy. A dedicated panel actor with smaller permissions is a later improvement.
- Approvals use the assistant's approval service: the button sends the card code, and the model never sees the decision as text from the owner. The authenticator code is typed in a field outside the conversation, goes from the panel to the assistant gate and is never stored or logged.
- Markdown is rendered into React components without raw HTML; links are limited to https, http and mailto; external images do not load; real HTML is published as an isolated view and shown as a card. The main application gets its own Content-Security-Policy.
- The panel keeps the current message box working until the chat is approved, then turns it into a shortcut that opens the chat with the subject as context.

## Consequences

- The chat works for Claude and for the Grok fallback because both go through the same harness; text streaming depends on partial messages being available, otherwise answers arrive in whole blocks.
- The panel needs a relay module with state (the ring and the connections), which fits neither the stateless actions layer nor the HTTP edge; it gets its own module and a row in the import matrix.
- If the panel restarts in the middle of a turn, the turn continues in the assistant and the screen resumes from the journal. If the assistant restarts, the stream reconnects and the interface shows "reconnecting".
- Mobile browsers cut idle SSE connections in the background; the screen reconnects when visible again and resumes by id. The behavior of the Android browser behind `tailscale serve` for long periods is to be measured.
- Settings that affect the chat live in the assistant configuration, so security-relevant changes keep passing through the authenticator gate.
