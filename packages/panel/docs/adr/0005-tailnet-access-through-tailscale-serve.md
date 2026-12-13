# 0005. Access from the owner's own devices through `tailscale serve`, with one-time sign-in links

Date: 2026-12-12. Status: accepted. Amends [0004](0004-local-only-security.md).

## Context

The owner wants to open the panel on his phone. His devices are in a private Tailscale network (tailnet). ADR 0004 binds the server to 127.0.0.1 and refuses any other `Host` and `Origin`, and `wa-panel open --print` shows a URL with the permanent owner token, which must not travel through a chat.

## Decision

- Expose the panel with `tailscale serve`: HTTPS, tailnet only, proxying to `http://127.0.0.1:<port>`. Never `tailscale funnel` (public internet).
- `remoteHosts` in `config.json` (empty by default) lists extra `host[:port]` values. Each is accepted in `Host`, and `https://host[:port]` in `Origin` on owner writes. The match is exact: no wildcards, no `http://` origin. It is set with `wa-panel remote set --host ...|off|status`.
- The session cookie is marked `Secure` when `x-forwarded-proto` says the request came by HTTPS.
- `wa-panel open --print --once` prints `https://<first remote host>/auth?once=<token>`. The token is `nonce.expiry.HMAC(owner token)`, valid for 30 minutes and for one use. The server remembers used nonces until they expire, and refuses tokens issued before it started, so a restart does not revive a used link. `/auth` has no `HEAD` route, so a `HEAD` probe does not spend a link.

- **Sign-in by Tailscale identity**, so that no secret has to travel through a chat (the WhatsApp daemon redacts the end of tokens in messages, and the panel does not try to get around that). `tailnetOwnerLogins` (empty by default, exact list, no wildcards) holds the Tailscale logins treated as the owner; `wa-panel remote set --host ... --owner-login ...` sets it. `tailscale serve` adds `Tailscale-User-Login` to requests that come from the tailnet. `GET /auth/tailnet` issues the same session cookie (`Secure; HttpOnly; SameSite=Strict`) and answers 200 with a small page that goes on to `/?login=tailnet`, only when all of these hold: the `Host` is one of `remoteHosts`, `x-forwarded-proto` is `https`, and the login header is in the list (compared case-insensitively). Anything else gets 401, with a page in pt-BR that says which condition failed and shows the reported login masked (`a***@domain`). Every answer of these routes is `Cache-Control: no-store`. A request on a loopback `Host` (`127.0.0.1`, `localhost`) never qualifies, so a local process cannot forge the header on that path. The entry page (`/`) on a remote host, for a vouched owner without a valid cookie, redirects to `/auth/tailnet` once; if it comes back with the `login=tailnet` marker and still has no cookie, it shows a page "Não consegui guardar a sessão neste navegador" instead of redirecting again, so the flow cannot loop. Opening the address on the phone signs in with no token in the URL. The one-time link stays available as a fallback.

### Why the answer is a page and not a redirect

A first version answered `/auth/tailnet` with a 303 to `/`. In Chrome on Android, opening the address from another app (a link in a chat) looped until `ERR_TOO_MANY_REDIRECTS`. Reproduced with Chrome on the Mac, through the real `tailscale serve`: a navigation started from another site keeps the whole redirect chain cross-site, Chrome stores the `SameSite=Strict` cookie but does not send it on the next hop of that chain, and `/` kept redirecting. Typing the address worked, which is why `curl` did not reproduce it. A page that the browser itself navigates away from is a new, same-origin navigation, and the cookie is sent. The session cookie stays `Strict`; it was not weakened to `Lax`.

## What does not change

The server still listens on 127.0.0.1 only. Every `/api` route still needs the owner cookie or the agent token, writes by the owner still need an accepted `Origin`, views still run sandboxed, and tokens are not logged. With `remoteHosts` empty the behaviour is that of ADR 0004.

## Threats

- **Who reaches it.** Every device and user the tailnet ACL allows to connect to this machine on the served port. Without a credential they get the static web assets, `/api/health` and `/auth`. The default ACL of a personal tailnet allows all of its devices; anyone added or shared into the tailnet later is included unless the ACL says otherwise. To narrow it, allow only the owner's devices on the served port in the tailnet ACL.
- **Who the identity sign-in admits.** Any device signed in to Tailscale as a listed login that can reach the served port. A device shared with the same user, or another device of that user (a phone someone else holds, an unlocked laptop), signs in with no further step; the cookie then lasts 30 days. Tailscale tags and shared-in users have no such login and are refused.
- **The header is trusted.** The panel believes `Tailscale-User-Login` because it is reached only through `tailscale serve` on loopback. A local process of the same OS user can reach the owner token in the state directory anyway, so forging the header on a remote `Host` adds no power; on a loopback `Host` it is ignored. If something other than `tailscale serve` is made to proxy to the panel, it must strip that header from clients, or `tailnetOwnerLogins` must stay empty. It was not verified that `tailscale serve` removes a client-sent copy of the header, so the Host and `https` conditions are not a substitute for the ACL.
- **A leaked one-time link** gives a 30-day owner session to whoever opens it first, if that device is in the tailnet. If the link answers "Invalid token" to the owner, treat it as used by someone else.
- **A link preview** that fetches the URL with `GET` would spend it. The sender of the link must not generate previews, or must run outside the tailnet.
- **A lost phone** keeps its session. Remove the device from the tailnet. To end every session, delete `owner.token` in the state directory, run `wa-panel setup` and restart the panel.
- **Cookies are not isolated by port.** The phone sends the session cookie to any other service served on the same host name. Serve only services you trust there.
- **The agent routes** are reachable from the tailnet too, and still need the agent token.
- Tailscale HTTPS certificates publish the machine and tailnet names in Certificate Transparency logs.

## Undo

```sh
tailscale serve --https=10000 off
wa-panel remote off          # clears remoteHosts and tailnetOwnerLogins
launchctl kickstart -k gui/$(id -u)/com.wa-agent-assistant.panel
```

To turn off only the identity sign-in and keep the address, run `wa-panel remote off`, then `wa-panel remote set --host <host>` (the logins stay empty because `--owner-login` is omitted), and restart the panel. An older version of the panel rejects the `remoteHosts` and `tailnetOwnerLogins` keys, so remove both from `config.json` before going back to it.
