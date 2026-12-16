# 0009. Web Push is sent by the panel server, which follows the assistant's chat on its own while a device is subscribed

Date: 2026-12-14. Status: Accepted. Builds on [0005](0005-tailnet-access-through-tailscale-serve.md) and [0007](0007-panel-chat-as-assistant-channel.md).

## Context

The bell tells the owner of news only while a panel window is open. He asked for a system notification with the panel closed, on his phone.

## Decision

- **Standard Web Push (VAPID)**, no vendor service of ours: the browser's own push service carries an encrypted message to the service worker of the panel. It needs HTTPS, which `tailscale serve` already gives (ADR 0005); on iPhone the panel must be installed on the home screen.
- **The panel server sends it**, not the assistant. The server already owns the owner's session, the routes' protection, its database and the chat relay (ADR 0007), and sees the pending items as they are written. The assistant gains no new route or dependency.
- **The relay follows the assistant with no browser open** while at least one device is subscribed (`keepAlive`), and hands every stored event to the push service (`observer`). Without subscribed devices nothing changes: it stops with the last browser, as before.
- **Nothing is pushed to a screen the owner looks at.** Each panel window reports "visible and focused" every 25 s (valid 60 s); any such window holds the push back. The service worker checks again at delivery, against a push that was in flight when the window came to the front.
- **Same sources and words as the bell**, an item once (by the bell's id), only while fresh (15 minutes), so neither a reconnection nor a restart brings old news. Requests for a yes or a code are `urgent` (high urgency, 1 hour of TTL).
- **VAPID keys in `vapid.json`** in the state directory (0600, `wx` creation), made on the first need. Subscriptions in MongoDB (`push_subscriptions`), keyed by a digest of the endpoint, at most 10, dead ones (404, 410) removed.
- **Dependency:** `web-push` 4.0.0 (MPL-2.0, four small dependencies, `pnpm audit` clean), confined to `push/transport.ts` behind the `PushTransport` port, so tests use a fake and no network.

## Consequences

- A push can reach a device only if the push service of its browser is reachable from the machine that runs the panel (outbound HTTPS).
- The endpoint and keys of a subscription are secrets of the owner: they are stored behind the database credentials, never returned by an API and never logged.
- The `sub` claim of the VAPID token is the panel's own https address when `remoteHosts` has one, otherwise a reserved example address. Apple's push service is the strictest about it and was not tried here.
