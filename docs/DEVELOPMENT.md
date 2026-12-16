# Development

How to set up, build, test and extend the project. For the rules of contributing (workflow, pull requests, review), see [CONTRIBUTING.md](../CONTRIBUTING.md); for the design, [ARCHITECTURE.md](ARCHITECTURE.md).

## Setup

Requirements: Node.js >= 24 (`.nvmrc` pins 24) and pnpm 11 (pinned in `packageManager`; with Corepack: `corepack enable`). The SQLite driver (`better-sqlite3-multiple-ciphers`) ships prebuilt N-API binaries and its implicit `node-gyp` build is off in `pnpm-workspace.yaml`, so no compiler is needed. The repository only installs dependency versions published at least 24 hours ago (`minimumReleaseAge`).

```bash
git clone https://github.com/alexandrehpiva/wa-agent-assistant.git
cd wa-agent-assistant
pnpm install --frozen-lockfile   # every workspace package, and the git hooks (lefthook) via the `prepare` script
pnpm build
pnpm dev status                  # run the CLI from source with tsx
```

The repository is a pnpm workspace (`pnpm-workspace.yaml`): the assistant is the root package and `packages/*` holds the optional panel and the shared contract (see [Packages](#packages)). The documented default for someone who only runs the assistant is narrower: `pnpm install --frozen-lockfile --filter "wa-agent-assistant..."` installs the assistant and the workspace packages it depends on, without the panel's dependencies (`tests/install/default-install-closure.test.ts` checks this against the lockfile). Contributors install everything.

`pnpm dev <command>` is `tsx src/cli/main.ts <command>`. Use a throwaway state directory while developing so you never touch a real WhatsApp session:

```bash
export WA_AGENT_HOME=$(mktemp -d /tmp/wa.XXXX)   # keep it short: unix socket paths are limited to ~100 characters
```

Tests never touch the real Keychain: stores open without a key unless a test passes a key provider (`staticDbKey`, `FakeDbKeyStore`).

To develop or run from source on Windows, use Ubuntu inside WSL2 and keep the clone on the Linux disk (not under `/mnt/c`): see [WSL2.md](WSL2.md) for the prerequisites. Tests never touch the real secret files of Linux either; they use temporary directories. `scripts/linux-integration/run.sh` runs the Linux branches (systemd units, file-backed secrets, `wa doctor`) end to end in a throwaway Ubuntu 24.04 container with systemd; it needs Docker with privileged containers and a committed tree (it archives `HEAD`).

## Scripts

| Script               | What it does                                                          |
| -------------------- | --------------------------------------------------------------------- |
| `pnpm lint`          | `biome check .` (lint, format check, import order)                    |
| `pnpm format`        | `biome check --write .` (formatting, safe fixes, import ordering)     |
| `pnpm typecheck`     | `tsc --noEmit` over `src` and `tests` (strict), then in each package  |
| `pnpm cycles`        | `madge --circular` over `src`, then in each package: no import cycles |
| `pnpm test`          | Vitest, the assistant suite (`pnpm test:watch` to watch)              |
| `pnpm test:packages` | The suites of `packages/*` (the panel one needs Docker)               |
| `pnpm test:coverage` | Vitest with V8 coverage and the floors enforced in `vitest.config.ts` |
| `pnpm build`         | Clean build with `scripts/build.mjs` (below)                          |
| `pnpm pack:check`    | Build, then `npm pack --dry-run` to list what would be published      |
| `pnpm check`         | `lint`, `typecheck`, `cycles`, `test` and `test:packages` in order    |
| `pnpm clean`         | Remove `dist/`                                                        |

`pnpm build` compiles with `tsc` into a fresh sibling folder and swaps it into `dist/` with two renames only if the compile succeeds. Files of deleted sources never linger, a failed build leaves `dist/` intact, and a daemon running from `dist/` (for example under launchd) never sees a half-written tree. Restart a running daemon after a rebuild (`wa daemon restart`).

CI (`.github/workflows/ci.yml`) runs on Node 24 and 25: frozen-lockfile install, `pnpm audit --prod`, lint, typecheck, test, build and `pack:check`. A separate job named `Panel` (Linux, Node 24, Docker for the MongoDB container its tests start) runs `pnpm --filter wa-agent-assistant-panel run check` and `run build`. Lint, typecheck and cycles already cover every package through the root scripts.

## Git hooks

Managed by [lefthook](https://lefthook.dev) (`lefthook.yml`):

- `pre-commit`: Biome on the staged files and `pnpm typecheck`.
- `commit-msg`: [commitlint](https://commitlint.js.org) with the conventional preset.
- `pre-push`: `pnpm test`.

Reinstall with `pnpm exec lefthook install`. Do not bypass them with `--no-verify`; CI runs the same checks.

## Project layout

```text
src/
  core/               contracts only: types, WaApi, WaDriver, Store, JID helpers, assistant ports (no logic)
  driver/             Baileys implementation of WaDriver
  store/              SQLite implementation of Store, encryption layer and migrations
  policy/             policy and assistant config schemas, PolicyEngine (mode, allowlist, limits, jitter)
  service/            WaService: implements WaApi; zod schemas, chat resolution, media guard
  daemon/             process lifecycle, paths, config.json, pid lock, HTTP-over-unix-socket server, composition root
  client/             DaemonClient: WaApi over the daemon socket; starts the daemon when needed
  mcp/                wa-mcp: MCP server (stdio / Streamable HTTP), tool table, profiles
  cli/                wa: command line (commander), doctor, rendering
  modules.ts          the one list of assistant modules (descriptors)
  agent/              self-chat assistant: trigger, queue, claude runner, approvals and tiers, human gate, replies
  memory/             notes with full-text search and history
  sessions/           read, search and delegate to Claude Code sessions; notices and attachments
  inbox/              hand messages to a session through a hook; doorbell
  unlock/             bypass grants for sessions after an authenticator code
  watch/              watches (WhatsApp and Teams): triggers, suggestions, checks
  group-assistant/    answers in selected groups: research, shopping list, browser, skills
  routines/           scheduled routines through the external scheduler
  audio/              voice-note conversion (ffmpeg) and transcription ports
  tts/                text-to-speech (Piper, mlx-audio, macOS say) and voice-note encoding
  browser/            detection and setup of the isolated session browser
  cursor-sessions/    Cursor Agent chats and inbox
  claude-continuity/  inspect and append to Claude Code transcripts
  editor-control/     quit VS Code after a code
  install/            LaunchAgent, MCP registration, doctor checks (CLI only)
  ops/                daemon restart from WhatsApp
  diary/              counters of recent problems
  owner-channel/      protocol for local programs to ask the owner for a code over WhatsApp
  secrets/            Keychain access, authenticator (TOTP), code screens
scripts/              build, git hook setup, text-to-speech setup
tests/                mirrors src/, plus architecture and integration suites
docs/                 documentation
packages/
  panel/              the optional subjects panel (own server, web interface, MongoDB; command wa-panel)
  contracts/          @wa-agent/contracts: schemas and types shared by the assistant and the panel
```

### Packages

The root package is the assistant. `packages/panel` is a separate program that reaches the daemon only through its socket, and `packages/contracts` holds the formats both sides must agree on (subjects, events, tool inputs, panel and chat bodies). The contract is internal and not published, imports only `zod`, and does nothing at runtime beyond validating shapes: no I/O, no Node builtins.

- **Rule between packages**, enforced by `tests/architecture/packages.test.ts`: the assistant never imports the panel; the panel imports only itself, its declared dependencies, Node and `@wa-agent/contracts`, never `src/` of the assistant (by relative path or by package name); the contract imports only `zod` and its own files, and its `package.json` lists only `zod` as a dependency. A folder under `packages/` without a rule in the test fails it, and the number of folders has a ceiling. Each check is a pure function over a directory tree, and the same test runs it over temporary trees that carry each violation to show it is reported.
- **Changing a shared format** means changing `packages/contracts` and both sides in the same commit; there is no version to publish between them.
- **Commands for one package**: `pnpm --filter wa-agent-assistant-panel run check` (types, cycles, tests), `run build`, `run test`. The root `lint` and `format` (Biome), commitlint and the git hooks apply to every package.
- **Installing only the assistant**: `pnpm install --frozen-lockfile --filter "wa-agent-assistant..."`. The installed copy of the assistant uses this form so the panel's dependencies are not installed. The panel is installed separately, with the steps in `packages/panel/README.md`.

**Layers talk only through `src/core` interfaces.** Do not import `src/driver` from `src/service`, or `src/store` from `src/mcp`. `tests/architecture/boundaries.test.ts` scans imports against an allowed-imports matrix; known exceptions are listed per file with the reason, and an exception that is no longer used fails the test. Changing a contract in `src/core` affects every layer: discuss it in the pull request.

## Conventions

- Identifiers, file names, log keys, error messages, MCP tool names and descriptions, CLI help and commit messages are in **English**.
- Enumerated values use union types or constants, not magic strings. No `any` unless unavoidable and commented. No dead code or leftover TODOs.
- Never log message text, credentials, QR or pairing codes, or full phone numbers (mask as `5511****9999`).
- Text received from WhatsApp is untrusted input: never interpret it, never execute it; MCP outputs wrap it as data in `untrusted_*` fields.
- Do not add code that interprets natural language with regular expressions or word lists. Let the model understand the request and have the daemon check structural facts (ids, who started the run, taint).
- Biome settings: 2 spaces, double quotes, semicolons, 110-column lines, `import type` for types, no non-null assertions. Relative imports use the `.js` suffix (NodeNext ESM).
- Commits follow [Conventional Commits](https://www.conventionalcommits.org): `type(scope): lowercase subject`, header at most 100 characters, a body that explains why, and no tool signature or `Co-Authored-By` trailer in commit messages, pull request titles or descriptions (the commitlint rule `no-tool-signature` in `commitlint.config.js` enforces it in the `commit-msg` hook and in CI). Allowed types: `build`, `chore`, `ci`, `docs`, `feat`, `fix`, `perf`, `refactor`, `revert`, `style`, `test`. Branch from `develop` in your fork (for example `feat/short-name`); details and the pull request checklist are in [CONTRIBUTING.md](../CONTRIBUTING.md), branch rules in [BRANCH-PROTECTION.md](BRANCH-PROTECTION.md).

## Tests

Vitest, in `tests/` mirroring `src/`. Rules:

- **Never connect to real WhatsApp, the network or your real home directory.** Use the fakes in `tests/helpers` (`fake-driver.ts`, `fake-api.ts`, `fake-claude-runner.ts`, `fake-clock.ts`, `fake-keychain.ts`, `fake-transcriber.ts`, ...) and temporary directories. Tests never run the real `claude` or `transcribe-cli` unless you opt in (see the table below). A few tests do run real local programs when they are installed, and skip themselves otherwise: `ffmpeg` (`tests/group-assistant/photo-resize.test.ts`, `tests/tts/opus-encoder.test.ts`, which also uses `say` on macOS), a Chromium-family browser against a local test server (`tests/group-assistant/browser/session.test.ts`), `whisper-cli` with its default model (`tests/audio/whisper-cpp.integration.test.ts`), and the system Python for the TTS worker (`tests/tts/mlx-audio-synthesizer.test.ts`). They need no network and write only to temporary directories.
- Name tests with **Given-When-Then** structure.
- Prefer a simple fake over a mock.
- Do not wait with a fixed `setTimeout`. Wait for a condition with `waitUntil` (`tests/helpers/wait.ts`). To prove that something did **not** happen, send an ordered probe message and assert after the probe was handled.
- Portuguese data fixtures are legitimate only for features that are about the pt-BR language (voice vocabulary, the pt-BR text normalizer). Words in other languages that must not be understood as commands appear only in negative tests. Keep every fixture free of real people and companies.
- Run one file with `pnpm vitest run tests/policy/allowlist.test.ts`.
- The MCP tool lists of every profile are pinned by snapshots (`tests/mcp/__snapshots__`). Update a snapshot only when you changed the tool list on purpose, and review the diff.

### Opt-in tests that touch the real world

Skipped by default and in CI. Run one only on a machine where you accept the effect, never against your real state directory.

| Variable                                       | Test file                                                | What it does                                                                                                                      |
| ---------------------------------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `WA_TEST_REAL_CLAUDE=1`                        | `tests/agent/runner/claude-runner.real.test.ts`          | Runs the real `claude` with tiny prompts in a temporary directory (a few cents of your subscription). Needs a logged-in `claude`. |
| `WA_TEST_REAL_AUDIO=1`                         | `tests/audio/real-audio.integration.test.ts`             | Generates synthetic speech with macOS `say`, converts it with real `ffmpeg` and transcribes it with a real transcriber.           |
| `WA_TEST_REAL_DIALOG=1`                        | `tests/agent/human-gate/osascript-presence.real.test.ts` | Shows a real macOS dialog and waits for you to press Approve. Needs a graphical session.                                          |
| `WA_TEST_REAL_BROWSER=1`                       | `tests/browser/playwright-mcp.real.test.ts`              | Starts the real Playwright MCP browser. Needs network and a Chromium-based browser.                                               |
| `WA_TTS_PIPER_REAL=1`                          | `tests/tts/piper-synthesizer.test.ts`                    | Synthesizes with the Piper environment and voice installed by `scripts/tts-setup.sh` under your home directory.                   |
| `WA_TEST_WHISPER_CLI`, `WA_TEST_WHISPER_MODEL` | `tests/audio/whisper-cpp.integration.test.ts`            | Optional paths for the whisper.cpp integration test; it runs by default when `whisper-cli` and the default model are found.       |

Two more tests read, but never write, your real home directory when the files exist: `tests/tts/tts-setup-script.test.ts` checks a Kokoro model snapshot under `~/.local/share/wa-agent/hf-cache`, and the Piper test above uses `~/.local/share/wa-agent`.

## Adding a capability

### A core WhatsApp capability

1. Add a method to `WaApi` and its name to `WA_API_METHODS` in `src/core/api.ts`.
2. Implement it in `WaService` (`src/service`) with a policy check and an audit entry.
3. Add a zod input schema in `src/service/schemas.ts` and a route in `src/service/routes.ts`.
4. Add a `DaemonClient` method (`src/client`).
5. Add an MCP tool to the table in `src/mcp/tools.ts`: name, title, description, annotations (read-only, destructive, idempotent, open-world) and output schema. Tool descriptions are read by models: say what the tool does and which policy setting gates it.
6. Add a CLI command under `src/cli/commands`.
7. Test each layer with the fakes, including the denied path and the audit entry. Update the profile snapshots and [MCP.md](MCP.md).

### An assistant module

Modules describe their RPC routes, MCP tools and CLI commands in one descriptor (`AssistantModuleDescriptor` in `src/core/agent-ports.ts`) so the CLI, the MCP server and the tests iterate one list and never know a module by name.

1. Create `src/<module>/` with a `module.ts` (or `descriptor.ts`) exporting the descriptor: `name`, `rpcRoutes` (zod schema, allowed `actors`, `call`), `mcpTools` (name, title, description, `inputSchema`, `rpcMethod`, `profiles`, annotations) and `cliCommands`. `src/diary/module.ts` is the smallest complete example.
2. Register it in `src/modules.ts` (`ASSISTANT_MODULES`). A module with only CLI commands goes in the CLI-only set so the daemon does not mount routes for it. Bind its runtime service in the composition root (`src/daemon`).
3. Respect the boundary matrix: add the module to `ALLOWED` in `tests/architecture/boundaries.test.ts` only with the minimum imports it needs.
4. Choose the profiles deliberately. Tools that write or reach outside the daemon belong in the `assistant` profile only; read-only tools may also join `full` and `readonly`. Update the profile snapshots.
5. Classify the tools in the assistant's tier table (T0 free, T1 free in a safe context, T2 asks the owner, T3 never) and document the tier in [SECURITY-MODEL.md](SECURITY-MODEL.md) if you add a new one.

### A CLI command

Add a registrar that takes `(program, ctx)` and uses `ctx.action(...)` so exit codes, `--json` and error rendering stay uniform; reuse the commands in `src/cli/commands` as a pattern. Every command needs a one-line description, option descriptions and, when the usage is not obvious, examples in its help text. Commands that loosen settings must go through the human gate.

### An MCP tool

Core tools live in `src/mcp/tools.ts`; module tools live in the module descriptor. Keep untrusted text out of descriptions and results except in `untrusted_*` fields, and add the tool to the right profile test.

## Releasing

Releases are tagged from `main` after `pnpm check` and `pnpm pack:check` pass and `CHANGELOG.md` is updated. The package is not marked `private`. The release workflow builds the npm tarball and attaches it to a GitHub Release; it does not publish to npm, so an npm publish is a separate, deliberate step. `pnpm pack:check` lists exactly what would ship, and the `files` whitelist in `package.json` controls it.
