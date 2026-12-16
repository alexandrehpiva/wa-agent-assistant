# ADR 0003: A temporary, unredacted link to the owner's own chat

Status: accepted.

## Context

Everything the daemon sends to the owner passes the secret redactor (`src/agent/reply/redactor.ts`, the only text path to the own chat). A session that finished a job and wanted to hand over a login link for a local panel, such as `https://<host>.ts.net:10000/auth?once=<long random token>`, sent exactly what the redactor exists to mask: a long random value in a link. The owner received the link cut off at `[redacted:...]` and could not open it.

The redactor is right in general. The need is narrow: one kind of text, for one reader (the owner), that is useful only for a short time.

## Options considered

1. **Turn off the high-entropy rule inside links for every notice** (the redactor already has `keepUrls`). Any session, or any text a session relays, could then carry a secret out in a link to any host. Rejected: it widens the existing path for everyone to fix one case.
2. **A per-send flag that skips redaction.** The flag is what a misled agent would set. Rejected: nothing in the content or the destination limits the damage.
3. **A separate kind with its own gates and its own lifetime** (`--kind secret_link`). The unredacted text has a fixed destination (the owner's own chat), a content check (links on an allow list of the owner's own hosts, short text), and a deletion after a short time. The rest of the system is unchanged.
4. **Send the link through another channel** (a file, a clipboard, a local web page). Out of the daemon's reach from WhatsApp, which is where the owner is when this happens.

## Decision

Option 3. `wa notify --kind secret_link --session <id> [--ttl <seconds>] --text -`.

- **Channel.** The same one `wa notify --session` already uses: a new route `agentNotifySecretLink`, actor `cli` only, for a session the daemon knows. It does not pass through the notification store, the ingestion or the wake: no model ever reads the text, and no assistant run is started by it.
- **Gates, all or nothing.** The destination is fixed by the transport (`WaService.sendSelfEphemeralText`, internal, no recipient parameter, not on `WaApi`, RPC or MCP). The content is one to three `http(s)` links whose host is on `assistant.notify.secretLink.allowedHosts` (default `*.ts.net`, `127.0.0.1`, `localhost`, `100.64.0.0/10`), without a user or password, plus a text of at most 300 characters in all; another URL scheme is refused. The text around the links goes through the normal redaction. A failure of any gate refuses the whole send with a clear reason: it never falls back to a redacted send, and never to an unredacted one.
- **Lifetime.** The message is deleted for everyone after `--ttl` (default 120 s, at most 600 s). The schedule is the table `ephemeral_secrets` (schema v8: chat, message id, session id, times, state; no text), so a restart re-arms it. A failed deletion is retried for about 50 minutes; after that the audit log gets an alert line and the owner gets an ordinary message (it carries no secret, the daemon does not keep one).
- **Never stored.** The id enters the ledger before the driver is called, and the echo, a redelivery or an edit of that id is dropped before any write, so the text is not in `messages`. The engine sends it with `linkPreview: null` (the default would fetch the link to build a preview and spend a one-time token) and its in-memory copy is wiped. The audit keeps session, hosts, ttl and deletion state. The notification store keeps a fixed placeholder, which is what the daemon attaches as "what this session sent you" to the owner's next reply.
- **Configuration.** `assistant.notify.secretLink`. Adding a host or raising any limit is a loosening and needs the authenticator code (`src/agent/human-gate/config-diff.ts`).

## Consequences

- A hijacked session can make the daemon send the owner a link to the owner's own tailnet or machine, with some words next to it, for a short time. It cannot send a link or text to anyone else, to another host, or in a form that stays.
- The owner sees the link in the chat and on every linked device until it is deleted; anyone who sees the screen in that time can use it. A one-time token the owner opens is spent anyway.
- A short text of letters only beside the link is not caught by the pattern redactor; the 300 characters bound it. A deletion that cannot be done for a long time leaves the message until the owner deletes it by hand, which is why the owner is told.
- The check of "a secret the daemon already knows" inside the links exists, but the daemon registers no known secrets with the redactor today, so it does nothing in production until something does.
- The driver option `noLinkPreview` is general and any future send of a one-time link can use it.
