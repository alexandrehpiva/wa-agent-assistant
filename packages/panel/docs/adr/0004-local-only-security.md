# 0004. Local-only server with owner cookie, agent token, Host and Origin checks, sandboxed views

Date: 2026-12-11. Status: accepted, amended by [0005](0005-tailnet-access-through-tailscale-serve.md) (optional access from the tailnet).

## Context

The panel shows private data and can send requests to the assistant as the owner. Binding to 127.0.0.1 keeps it off the network, but any web page the owner visits can still try to reach `127.0.0.1:4310` (CSRF, DNS rebinding), and any local process of the same user can call it. The assistant itself and coding sessions must be able to publish content (events, views) without being able to impersonate the owner, and published HTML must not be able to read the panel's data.

## Decision

- Listen on 127.0.0.1 only. Refuse requests whose `Host` is not `127.0.0.1:<port>` or `localhost:<port>`.
- Owner access: a random owner token in the state directory (0600). `wa-panel open` opens `/auth?token=...`, which sets an HttpOnly, SameSite=Strict cookie and redirects to a URL without the token. All `/api` routes need the cookie; state-changing requests also need an `Origin` equal to the panel origin.
- Agent access: a separate random agent token (0600), sent as `Authorization: Bearer`. It may read subjects and post events, pending items, resolutions and views. It may not send messages to the assistant, change owner settings or read message bodies.
- Views: markdown is rendered without raw HTML. HTML is served from `/views/<id>/frame` with its own Content-Security-Policy and shown in an iframe with `sandbox="allow-scripts"` and no `allow-same-origin`, so it runs in an opaque origin without the cookie.
- Tokens never appear in logs; the server logs request metadata only.

## Consequences

- Opening the panel needs `wa-panel open` once per browser (the cookie lasts 30 days).
- Local processes of the same OS user that can read the state directory can act as the owner; that is the same boundary as the daemon's socket.
