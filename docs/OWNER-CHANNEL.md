# Owner channel (`owner-channel@1`)

The owner channel lets another program on your Mac ask **you** for an approval code through WhatsApp, without any language model ever seeing the code.

It is a small, generic, local protocol. The daemon is the **server**; any local program that needs your approval is a **provider** (client). Providers stay independent: a provider needs no WhatsApp code, and the daemon needs no provider code. They only speak this protocol.

Related documents: [SECURITY-MODEL.md](SECURITY-MODEL.md#secret-screens-owner-channel-and-vault-bridge), [INTEGRATIONS.md](INTEGRATIONS.md#owner-channel), [ARCHITECTURE.md](ARCHITECTURE.md).

## Contents

- [When to use it](#when-to-use-it)
- [Who is a client of whom](#who-is-a-client-of-whom)
- [Transport and framing](#transport-and-framing)
- [Methods](#methods-provider-to-server)
- [Events](#events-server-to-provider)
- [Errors](#errors)
- [What you see in WhatsApp](#what-you-see-in-whatsapp)
- [How your reply is read](#how-your-reply-is-read)
- [What a model sees and never sees](#what-a-model-sees-and-never-sees)
- [Operating it](#operating-it)
- [Limits and accepted risks](#limits-and-accepted-risks)
- [Implementing a provider](#implementing-a-provider)

## When to use it

A local program (a CLI or an MCP server, for example a local provider such as the Teams CLI) must get your approval for a sensitive change, and you want to give it **from your phone**, with the code of your authenticator app, instead of typing in a terminal. The same pattern already protects policy changes in this project.

```
Agent (Claude Code) --shell or MCP--> provider program
                                         |  describes the request and CHECKS the code
                                         |  (the authenticator seed is the provider's)
                                         v   owner-channel@1 (unix socket)
                                      daemon (server)
                                         |  fixed message frame, claims your reply,
                                         |  passes the code to the provider
                                         v
                                      your own WhatsApp chat
```

## Who is a client of whom

- The **daemon is the server**. It listens only while the assistant runtime is on (that is, while there is a channel to you).
- A **provider** describes the request from its own data (never from a model) and **checks the code** with its own seed. The daemon never checks a third party's code and never stores a third party's seed. It returns only a verdict-driven outcome to you.
- **Nothing imports the other side's code.** Without the daemon there is no socket, and a provider falls back to its own terminal prompt.

## Transport and framing

| Item            | Rule                                                                                                                                                                                                                                                                                                  |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Socket          | Unix socket at `$OWNER_CHANNEL_SOCKET`, default `~/.owner-channel/owner-channel.sock`.                                                                                                                                                                                                                |
| Directory       | A neutral directory owned by you, mode 0700. The socket is mode 0600.                                                                                                                                                                                                                                 |
| Server startup  | The server creates the directory (0700). If the directory exists but is not yours, or is writable by group or others, it **does not listen** and logs `owner_channel_untrusted_path`. An existing file at the socket path is removed only if it is a socket owned by you.                             |
| Server shutdown | When the runtime stops: sends `channel_closed`, closes connections, deletes the socket.                                                                                                                                                                                                               |
| Client check    | Before connecting, a provider must verify the path is a socket owned by the current user, **not a symlink**, in a directory owned by the user and not writable by group or others. If the check fails, the socket is missing or the connection is refused: **no channel**, fall back to the terminal. |
| Framing         | UTF-8 JSON, **one message per line**, terminated by `\n`. A line above 16 KiB makes the receiver close the connection.                                                                                                                                                                                |
| Request         | `{"id": <integer>, "method": "<name>", "params": {...}}`                                                                                                                                                                                                                                              |
| Success         | `{"id": <same id>, "ok": true, "result": {...}}`                                                                                                                                                                                                                                                      |
| Failure         | `{"id": <same id or null>, "ok": false, "error": {"code": "<code>"}}` (`id` is `null` when the line was not valid JSON or had no usable id)                                                                                                                                                           |
| Event           | `{"event": {"type": "<type>", ...}}` (server to provider, no `id`)                                                                                                                                                                                                                                    |

One connection is one provider. A provider that needs several simultaneous requests opens several connections.

```mermaid
sequenceDiagram
  participant P as Provider
  participant S as Daemon (server)
  participant O as You (WhatsApp)
  P->>S: hello
  S-->>P: result (kinds, channelReady)
  P->>S: open_request
  S-->>P: result (requestId, shortCode, expiresAt)
  S->>O: fixed message frame
  O->>S: reply with the code (claimed, deleted, never stored)
  S-->>P: event code (requestId, code)
  P->>P: check the code with its own seed
  P->>S: verdict (accepted | wrong | replayed | locked | failed)
  S->>O: fixed outcome text
```

## Methods (provider to server)

### `hello` (required, first)

```json
{
  "id": 1,
  "method": "hello",
  "params": { "protocol": "owner-channel@1", "provider": { "id": "my-provider", "label": "My Provider" } }
}
```

| Field            | Rule                                                        |
| ---------------- | ----------------------------------------------------------- |
| `protocol`       | Must be `owner-channel@1`, else `unsupported_protocol`.     |
| `provider.id`    | `^[a-z0-9][a-z0-9-]{1,39}$`                                 |
| `provider.label` | 1 to 40 characters; the server reduces it to one safe line. |

Result: `{"protocol": "owner-channel@1", "kinds": ["approval_code"], "channelReady": true}`. A second `hello` on the same connection is `bad_request`. Any other method before `hello` is `hello_required`.

### `open_request`

```json
{
  "id": 2,
  "method": "open_request",
  "params": {
    "kind": "approval_code",
    "title": "Allow sending to a new chat",
    "lines": [
      "Account: work (example.com)",
      "Target: 1:1 chat with Alex Example",
      "What changes: the agent may send messages to this chat."
    ],
    "authenticatorItem": "My Provider",
    "ttlSeconds": 600
  }
}
```

| Field               | Rule                                                                                                                                                                             |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kind`              | Only `approval_code` in v1: a six-digit authenticator code that **the provider checks**. `one_time_code`, `secret` and `credentials` are reserved and answer `unsupported_kind`. |
| `title`             | 1 to 80 characters.                                                                                                                                                              |
| `lines`             | 1 to 8 items, 1 to 160 characters each.                                                                                                                                          |
| `authenticatorItem` | 1 to 40 characters: the name of the item in your authenticator app, shown so you pick the right code.                                                                            |
| `ttlSeconds`        | Integer 60 to 600.                                                                                                                                                               |

All text fields are reduced by the server to safe single lines: no control or invisible formatting characters (bidirectional overrides, zero width), no double quotes, nothing WhatsApp would turn into a link, look-alike characters normalised.

- **One open request per connection.** A second `open_request` while one is open returns `too_many_open`.
- Result: `{"requestId": "<uuid>", "shortCode": "KQX", "expiresAt": <epoch ms>}`. No event for the request is sent before this result; if you reply while the frame is still being sent, the event waits. If `open_request` fails, no event for it is ever sent.
- Effect: the server sends you **one** WhatsApp message in the fixed frame described [below](#what-you-see-in-whatsapp).
- The short code is three letters (without `I` and `O`), chosen so it does not collide with any other open request of the daemon.

### `verdict`

The provider's answer to a `code` event. `params`: `{"requestId": "...", "outcome": "accepted" | "wrong" | "replayed" | "locked" | "failed"}`.

| Outcome    | Meaning                                                                                | Request after it                                       |
| ---------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `accepted` | The provider checked the code and already applied the change.                          | Closed                                                 |
| `wrong`    | The code did not match.                                                                | **Stays open** until it expires (you may send another) |
| `replayed` | The code was already used.                                                             | **Stays open** until it expires                        |
| `locked`   | The provider's own gate locked after repeated errors.                                  | Closed                                                 |
| `failed`   | The code was right but the provider could not apply the change (or hit another error). | Closed                                                 |

Result: `{}`. Error `no_request` if the request does not exist or is not waiting for a verdict. The server waits up to **30 seconds** after the `code` event; with no verdict it tells you in fixed text that the program did not answer, closes the request and sends `expired` to the provider.

### `cancel_request`

`params`: `{"requestId": "..."}`. Result `{}`. Closes the request; you receive fixed text saying the program gave up and nothing changed. Error `no_request` if it is not open.

## Events (server to provider)

| `type`           | Fields                         | When                                                                                                        |
| ---------------- | ------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `code`           | `requestId`, `code` (6 digits) | You replied with the code. **The only place the code travels.** The provider checks it and sends `verdict`. |
| `denied`         | `requestId`                    | You replied with a refusal (or `/cancel`). Request closed.                                                  |
| `expired`        | `requestId`                    | The deadline passed, or no verdict arrived within 30 s. Request closed.                                     |
| `channel_closed` | `reason` (`assistant_stopped`) | The assistant runtime stopped. All requests of the connection are closed and the connection will end.       |

If the provider's connection drops with a request open, the server closes the request and tells you in fixed text.

## Errors

| Code                   | Meaning                                                                            |
| ---------------------- | ---------------------------------------------------------------------------------- |
| `bad_request`          | A field is missing or malformed; invalid JSON; second `hello`.                     |
| `hello_required`       | A method other than `hello` came first.                                            |
| `unknown_method`       | The method does not exist.                                                         |
| `unsupported_protocol` | `hello.protocol` is not `owner-channel@1`.                                         |
| `unsupported_kind`     | `kind` is reserved or unknown in v1.                                               |
| `channel_unavailable`  | There is no channel to you right now (for example the assistant is not connected). |
| `too_many_open`        | The connection already has an open request.                                        |
| `no_request`           | The `requestId` is not open or not waiting for that call.                          |
| `internal`             | The server failed; the log records only the event name.                            |

## What you see in WhatsApp

The message is a **fixed frame built by the daemon**, with no model involved. The daemon's fixed texts and the refusal word are English. The frame below documents its structure:

```
Request KQX from a program on your Mac that identifies itself as: My Provider (my-provider)
It was made by a command or an agent session, not by you here in the chat.
Allow sending to a new chat
> Account: work (example . com)
> Target: 1:1 chat with Alex Example
> What changes: the agent may send messages to this chat.
If you made this request and it is exactly this, reply only with the 6-digit code of the item
'My Provider' in your authenticator (not the WhatsApp one). To refuse, reply deny. Valid until 14:32.
If you do not recognise the request, do not reply: it expires on its own and nothing changes.
```

- The provider's `lines` are prefixed with a marker and the title is not, so you can tell the provider's text from the daemon's fixed lines.
- With more than one open request (from the channel, a vault, or the daemon's own gate) the instruction line changes to say how many are open and to reply with the short code and the code (for example `KQX 123456`) or `deny KQX`.
- Outcome texts are fixed and begin with the provider label and short code. They never contain your code. They cover: approved (checked by the program itself), wrong code (you may resend until a time), code already used, locked after repeated errors, the program could not apply the change, refused, expired, the program gave up or closed, the program closed after receiving the code (outcome unknown: check in the program), the program did not answer, request already closed (late reply), ambiguous reply (resend with the short code), and still checking the previous code. Texts about ambiguity and unknown short codes begin with "Owner channel:" because they belong to no single provider.

## How your reply is read

A **secret screen** reads your reply before anything is stored. It is a structured command grammar, not free-text understanding.

Eligible message: text, written by you, in your own chat, not forwarded, timestamped at or after the request opened (minus a small clock margin).

| You send                                                                                                             | Result                                                                                                              |
| -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `KQX 123456` (short code and six digits)                                                                             | Code delivered to request KQX if open. If it closed in the last 10 minutes: a "request already closed" note.        |
| `deny KQX` or `KQX deny` (the single refusal word is `deny`, case and accents ignored, shared with the vault screen) | Refuses request KQX.                                                                                                |
| Six digits alone, or a lone `deny`                                                                                   | Applies to the channel request **only** when exactly one channel request is open and no vault request is open.      |
| Six digits alone with the daemon's own gate pending                                                                  | Passes through to that gate; the channel then accepts only the short-code forms.                                    |
| Ambiguous (channel and vault both open, or several channel requests)                                                 | The message is claimed and deleted, **delivered to nobody**, and you get a fixed note listing the open short codes. |
| Six digits with an unknown uppercase short code (a typo such as `KXQ 123456`)                                        | Claimed, deleted, delivered to nobody; you get a fixed "unknown short code" note.                                   |
| The code plus extra text (`KQX 123456 thanks`)                                                                       | **Not claimed**: it stays an ordinary chat message (accepted risk, same as the vault).                              |

Other rules:

- While the provider is checking a code, `deny KQX` does not refuse: you get "still checking the previous code". `/cancel` closes the request and sends `denied`, but its text says the code had already gone to the program and you must check there.
- The channel screen runs **before** the vault screen and the daemon gate screen. While any channel request is open the vault bridge behaves as if a gate request were pending (it claims only what carries its own code).
- A claimed message is never stored (not in the messages table, full-text index, inbox or session notes, and never shown to a model) and is deleted from WhatsApp by the same path as the vault and gate screens. The code leaves the screen in a microtask, becomes the `code` event line on the socket, and is gone.

## What a model sees and never sees

| Party                                                    | Sees                                                                                                                             | Never sees                                             |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| The agent session that asked the provider                | That a request was opened, its short code, deadline and outcome (`approved`, `denied`, `expired`, `locked`, `failed`, `pending`) | The code                                               |
| The WhatsApp assistant's model                           | Nothing: the frame and outcomes are fixed daemon text, and your reply is claimed before storage                                  | The request and the code                               |
| Logs, database, audit, telemetry, owner messages, errors | Provider id, kind, short code, outcome                                                                                           | The code, any seed, the contents of `title` or `lines` |

## Operating it

| Task                     | How                                                                                                                                                          |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Turn it on               | Enable the assistant runtime (`wa agent enable`). The socket exists only while it runs.                                                                      |
| Change the socket path   | Set `OWNER_CHANNEL_SOCKET` in the daemon's environment (and the provider's).                                                                                 |
| Check that it listens    | The socket file exists at the path with mode 0600, in a directory with mode 0700. `wa doctor` reports the daemon state.                                      |
| Daemon refuses to listen | Look for `owner_channel_untrusted_path` in `daemon.log`: the directory is not yours or is writable by group or others. Fix ownership and mode (`chmod 700`). |
| Provider cannot connect  | The assistant is off, the socket is missing, or the provider's own safety check failed. The provider should fall back to its terminal prompt.                |
| Request stuck            | Requests expire on their own (60 to 600 seconds, 30 s without a verdict). Reply `deny CODE` (CODE being the short code) to refuse.                           |

## Limits and accepted risks

- Any process of the same macOS user can open the socket and introduce itself as any provider. The frame says it "identifies itself as" and names the authenticator item; the real barrier is that you type the code only when you recognise the request. An agent with a free shell is not contained by this channel.
- Whoever controls your WhatsApp account (a linked device) can answer, but still needs the code.
- Without the assistant running there is no channel; providers fall back to the terminal.
- v1 opens only `approval_code`. The other kinds are reserved and not yet available.

## Implementing a provider

1. Resolve the socket path (`OWNER_CHANNEL_SOCKET` or `~/.owner-channel/owner-channel.sock`) and run the client-side safety check. If it fails, use your own terminal prompt.
2. Connect, send `hello`, and read `channelReady`.
3. Build `title` and `lines` from **your own data**, not from a model. Keep them short and factual: what changes, for which account and target.
4. Send `open_request`, remember `requestId` and `shortCode`, and show the short code in your own output so the agent can tell you which request to answer.
5. Read events. On `code`, check the six digits with your own seed (constant time, replay protection, attempt limits), apply the change, and answer `verdict`. On `denied`, `expired` or `channel_closed`, stop.
6. Never log the code, the seed, or the `title` and `lines` text.
7. Offer a way to wait for a pending request (poll or block with a timeout) and never loop on `open_request`.
