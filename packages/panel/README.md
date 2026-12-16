# wa-agent-assistant-panel

A local panel that organises the traffic of your self chat with the WhatsApp assistant into subjects. It is an extension of [wa-agent-assistant](https://github.com/alexandrehpiva/wa-agent-assistant) and lives in its `packages/panel` folder, as a package with its own dependencies, so the assistant itself does not grow into one large program.

The panel follows the self chat through the assistant's daemon socket, asks a model without tools to place each message in a subject, and keeps the result in a MongoDB container: subjects, short event summaries, pending items and views. Message bodies are not copied; they are fetched from the assistant when you open them. A web UI served on 127.0.0.1 shows the subjects, what is pending, and lets you resolve items or write to the assistant.

## Prerequisites

- Node.js 24 or newer
- pnpm 11 (the version is pinned in `packageManager`)
- Docker, for the MongoDB container
- wa-agent-assistant installed, with its daemon running

## Install

```sh
git clone https://github.com/alexandrehpiva/wa-agent-assistant
cd wa-agent-assistant
pnpm install --frozen-lockfile
pnpm --filter wa-agent-assistant-panel build
```

The install runs once at the repository root, which also installs the git hooks (lefthook): Biome and the type check before a commit, commitlint on the message, the assistant tests before a push. To install only the panel and what it needs, use `pnpm install --frozen-lockfile --filter wa-agent-assistant-panel...`.

## Commands

Run them inside `packages/panel`. Lint and formatting come from the repository root (`pnpm lint`, `pnpm format`).

```sh
pnpm check        # typecheck (server and web), import cycles, tests
pnpm test         # vitest, node and web projects
pnpm build        # server to dist/, web UI to dist/web
pnpm dev:web      # Vite dev server on 5310, proxying /api, /auth and /views to 127.0.0.1:4310
```

## Usage

```sh
wa-panel setup              # create ~/.wa-agent-panel (or $WA_PANEL_HOME), the tokens and the MongoDB credentials; safe to repeat
wa-panel db up              # start MongoDB (compose project wa-agent-panel, 127.0.0.1:27027) and wait until healthy
wa-panel serve              # run the panel on http://127.0.0.1:4310
wa-panel open               # open the panel in the browser, signed in (--print shows the sign-in URL instead)
wa-panel status             # health of the running panel, as JSON
wa-panel db status          # the MongoDB container
wa-panel db down            # stop MongoDB; the data volume is kept
wa-panel service install    # run the panel at login: LaunchAgent com.wa-agent-assistant.panel (macOS), systemd user unit wa-panel.service (Linux, WSL2)
wa-panel service status
wa-panel service uninstall  # unload and remove the LaunchAgent or the unit; state and data are kept
```

Settings live in `config.json` in the state directory: `port` (4310), `mongoPort` (27027), `daemonSocket`, `language` (`pt-BR` or `en`), and the `classifier` and `ingest` blocks. The server always listens on 127.0.0.1; there is no setting for that. `remoteHosts` (empty by default) is described below. `owner.token` signs the owner in, `agent.json` holds the URL and the token the assistant adapter uses, and `vapid.json` (made on the first Web Push use) holds the keys that sign pushes. These files are readable only by you.

`wa-panel service install` needs the built CLI (`pnpm build`), because the service runs `dist/cli/main.js`. Logs go to `logs/` in the state directory.

### Linux and WSL2

The same commands work on Linux, including Ubuntu in WSL2 (the step-by-step setup is in [docs/WSL2.md](../../docs/WSL2.md)). `wa-panel service install` writes `~/.config/systemd/user/wa-panel.service` (`$XDG_CONFIG_HOME` is respected) and starts it with `systemctl --user`; it needs the systemd user manager. In WSL2 that means `[boot]` with `systemd=true` in `/etc/wsl.conf`, then `wsl --shutdown` in Windows. If the manager is not running, the command stops and says so. Without systemd, run `wa-panel serve` in a terminal. On Windows itself there is no service: use WSL2.

The browser stays in Windows and opens `http://localhost:4310`. `wa-panel open` tries `wslview`, then `explorer.exe`, then `xdg-open`, and opens the panel with a one-time link, so the owner token never appears in the process list of Windows (the server accepts the one-time link on the loopback address as well). If no opener exists, use `wa-panel open --print` and paste the URL in the browser. Keep the state directory and the daemon socket inside the WSL home (ext4): Windows drives (`/mnt/c`) do not keep the file permissions that protect the tokens, and `wa-panel setup` and `service install` warn when either path sits there.

## Access from your phone (Tailscale)

The panel can answer to your tailnet through `tailscale serve`, with HTTPS. It keeps listening on 127.0.0.1. Never use `tailscale funnel`: that publishes it to the internet. Read [ADR 0005](docs/adr/0005-tailnet-access-through-tailscale-serve.md) for who can reach it. `name.example.ts.net` below stands for this machine's MagicDNS name.

Turn on (check `tailscale serve status` first and pick a free HTTPS port):

```sh
pnpm build
node dist/cli/main.js remote set --host name.example.ts.net:10000 --owner-login you@example.com
launchctl kickstart -k gui/$(id -u)/com.wa-agent-assistant.panel   # macOS; on Linux: systemctl --user restart wa-panel
tailscale serve --bg --https=10000 http://127.0.0.1:4310
```

`--owner-login` is your Tailscale login name (see `tailscale status --json`, field `User`). With it, opening `https://name.example.ts.net:10000` (typed, or from a link in another app) on a device signed in to Tailscale as that user enters the panel with no token and no link. Any device signed in as that user does the same, so remove a lost device from the tailnet. Leave the option out to keep this off.

Without the identity sign-in, or as a fallback, sign the phone in with a one-time link (the phone needs Tailscale connected):

```sh
node dist/cli/main.js open --print --once   # one use, 30 minutes; safe to send to yourself
```

Never send the URL of `open --print` without `--once`: it carries the permanent owner token.

Turn off:

```sh
tailscale serve --https=10000 off
node dist/cli/main.js remote off
launchctl kickstart -k gui/$(id -u)/com.wa-agent-assistant.panel   # macOS; on Linux: systemctl --user restart wa-panel
```

## Install as an app (Chrome on Android)

The panel is an installable web app, so it opens full screen from the home screen with its own icon. Open the tailnet address (see above) in Chrome on the phone, signed in, then open the menu (three dots) and choose "Instalar app" (on some versions the entry reads "Adicionar à tela inicial", and it then offers "Instalar"). Chrome only offers the install over HTTPS (or localhost), which `tailscale serve` provides; if the menu shows only "Criar atalho", the page was opened over plain HTTP, through an address that is not the `tailscale serve` one, or Chrome has not yet registered the service worker (reload once and wait a few seconds).

What ships: `web/public/manifest.webmanifest` (name, start page and scope at the root, standalone display, dark theme colours), the icons `icon-192.png`, `icon-512.png`, `icon-maskable-512.png` and `apple-touch-icon.png` (drawn by `scripts/generate-icons.mjs`; run `node scripts/generate-icons.mjs` after changing the design), and `web/public/sw.js`, registered by `web/src/pwa.ts` in the production build only.

The service worker exists to make the page installable (and to receive Web Push, below). It stores nothing and answers no request: no subject, message, file or API response is ever cached, and `/api/` (including the live stream) goes straight to the server. The server sends `sw.js` and the manifest with `Cache-Control: no-cache`, so a new version installs on the next visit, takes over the open pages and drops any cache an older version could have left. These static files need no sign-in; the entry page and the API keep theirs.

## Notifications with the panel closed (Web Push)

The bell notifies while the panel is open. To be told with the panel closed, turn on **Avisar com o painel fechado** in the bell's settings ("Ajustes dos avisos"): the browser asks for permission (only from that click), the device subscribes, and from then on the server sends a system notification (short title and description, the same text the bell shows) when something new waits for you and no panel window is in front of you: an answer or a file of the assistant, a request for a yes or a code, a new pending item. Tapping it opens the panel at the chat message or at the pending item, as the bell does. It is off until you turn it on, per device.

What you need:

- **HTTPS.** Web Push only works on a secure origin: use the `tailscale serve` address (see above), not `http://127.0.0.1:4310` from another device. On the computer that runs the panel, `localhost` counts as secure.
- **Android (Chrome, Brave, Edge, Firefox):** the permission and the switch are enough. The panel does not need to be installed.
- **iPhone and iPad (iOS 16.4 or later):** the panel must be installed on the home screen (Share, then Add to Home Screen) and opened from there; Safari tabs cannot receive pushes. The switch says so when it is not.
- A browser that blocked notifications for the site: allow them in the site settings; the switch says when that is the case.

How it works: the page (`web/src/features/notifications/push-controller.ts`) subscribes with the panel's public key and registers the subscription (`POST /api/push/subscriptions`); the service worker (`web/public/sw.js`) shows the push and opens the panel on a tap. The server (`src/push/`) follows the assistant's chat stream even with no browser open while at least one device is subscribed, and sends the push in the background (10 s limit; a failure only produces a log line with a status and a short digest). It holds the push back while a window reports that it is visible and focused (`POST /api/push/presence`, every 25 s, valid for 60 s), sends each item once (by the id the bell uses) and only while it is under 15 minutes old, with `urgency: high` and a 1 hour TTL for a request for a yes or a code and `normal` and 6 hours for the rest. A device the push service reports as gone (404, 410) is removed. At most 10 devices are kept; past that the one seen least recently goes.

The routes are owner only, like the rest of the API; the endpoint must be an `https` address on port 443 that is not an IP or a local name, and its size and the keys' size are limited. The VAPID pair is made by the server the first time a device asks for the key and kept in `vapid.json` in the state directory (mode 0600, never logged); deleting it only makes every device subscribe again. Subscriptions are in the `push_subscriptions` collection. There is no new setting or environment variable. The library is [`web-push`](https://github.com/web-push-libs/web-push) 4.0.0 (MPL-2.0).

## Layout

```
src/contracts/   domain types, zod schemas, ports, HTTP API contract, change bus
src/<module>/    config, daemon, classifier, ingest, store, actions, http, cli (see the architecture table)
src/main.ts      composition root
web/             React UI (Vite), imports only src/contracts
tests/           node tests; tests/architecture enforces the module boundaries
compose.yaml     MongoDB, own compose project and volume, bound to 127.0.0.1
docs/            architecture.md, specs/, adr/
```

## Documentation

- [docs/architecture.md](docs/architecture.md): modules, allowed imports, data flow, storage.
- [docs/specs/subjects-panel.md](docs/specs/subjects-panel.md): the product spec and acceptance criteria.
- [docs/adr/](docs/adr/): the decisions and the reasons behind them.

## Contributing

- Run `pnpm check` before every commit. To run one test file: `pnpm exec vitest run tests/contracts/bus.test.ts`.
- Commits follow Conventional Commits, in English, with a body that explains why. The commit-msg hook rejects tool signatures and `Co-Authored-By` trailers. Do not bypass the hooks.
- Names in code are English. Prose in docs, comments and commits is English. UI text is pt-BR and lives in one catalog (`web/src/i18n/pt-BR.ts`).
- Tests are Given-When-Then, in the names and in the body. Test data is fictional: phone `5511900000000`, names "Ana" and "Bruno", subject "Reforma da cozinha". No real numbers, names or message text.
- Only `src/config/` reads `process.env`.
- No `skip`, `only`, lint or type suppressions without a written reason.
- Never read or write files under `~/.wa-agent`: the daemon socket is the only door to the assistant.
- Never interpret natural language with regular expressions or word lists. That is the classifier's job; code checks structure only (schema, ids, sizes).
- Integration tests start their own MongoDB on first use (compose project `wa-agent-panel-dev-server`, port 27047, files in `$TMPDIR/wa-agent-panel-dev-server`) and leave it running. Stop it with `D="$TMPDIR/wa-agent-panel-dev-server"; WA_PANEL_HOME=$D docker compose -p wa-agent-panel-dev-server -f $D/compose.yaml down -v`. Do not touch containers or volumes that are not the panel's; the panel's own compose project is `wa-agent-panel`.
- Ports: panel 4310, MongoDB 27027, Vite dev server 5310.
- No secrets in code, logs, commits, tests or specs. Credentials live in the state directory (`~/.wa-agent-panel`, files with mode 0600).
- Test doubles stay in tests, never on the production path.
- Ingestion (`src/daemon`, `src/classifier`, `src/ingest`): the cursor moves only after a batch was classified and applied; the classifier gets message text on stdin, never in argv or logs.
- `src/contracts/` is stable: change it deliberately, because every layer depends on it.

## License

MIT. See [LICENSE](../../LICENSE).

## Web UI

The interface in `web/` is React 19 with Vite and plain CSS variables (light and dark follow the system). It talks only to the panel API described in `src/contracts/api.ts`, with same-origin cookies, and imports only types from `src/contracts`. The selected subject lives in the URL hash (`#/assunto/<id>`, `#/sem-assunto`). All texts are in `web/src/i18n/pt-BR.ts`.

Data is read through a small query cache (`web/src/data/`). The `change` events of `/api/stream` invalidate the affected queries, and the stream reconnects with backoff. Component tests use a fake `fetch` and a fake `EventSource` (`web/src/test/`). To look at the screens without a server, run `pnpm dev:web` and intercept `/api` in a browser script.

## Ingest and classification

`src/daemon` talks to the assistant's daemon over its unix socket: `SocketDaemonClient` implements `DaemonPort`, with typed errors (`DaemonUnavailableError` for a missing or refused socket and for timeouts, `DaemonRpcError` with the daemon's code). While the assistant runs, the daemon leaves the owner's own chat out of the long poll, so `waitSelfChat` falls back to paging `listMessages` when the answer carries a notice.

`src/classifier` implements `ClassifierPort` by running `claude -p` once per batch with no tools and the JSON Schema of `classifierOutputSchema`. The messages travel on stdin, never in argv. The command, model, timeout, language and extra arguments are constructor options. A non-zero exit, a timeout (the process group is killed), output that is not JSON or does not match the schema all end in a clear error.

`src/ingest` exports `startIngest(deps)`. It backfills a window on the first run, then follows the self chat: it keeps a batch until it is full or the debounce ends, classifies it, applies the result, and only then saves the cursor. A failing classifier or daemon leaves the cursor where it was and the loop retries with exponential backoff; a restart resumes from the saved cursor, and inserts are idempotent per message id.

The classifier also keeps the pending items true. Its answer carries `pendingChanges` (resolve, reopen or retitle, aimed at an event id it was shown or at the `seq` of a message of the same batch), and the input carries the open items with their age, the items finished in the last 48 hours, and the latest events of the subjects involved. The code applies a change only when the target is one of those ids and still in the state the change expects; the rest is dropped and counted in the log. Besides each batch, the ingest runs a review of every open item with no new messages: every `ingest.reviewIntervalMs` (default 30 minutes), and after `ingest.reviewIdleMs` (default 10 minutes) without messages when a batch came in since the last review. A review does not run when nothing is open, and a failing review is recorded in the ingest error without stopping the ingestion. Items the classifier closes show as "Resolvida automaticamente" with a "Reabrir" button.
