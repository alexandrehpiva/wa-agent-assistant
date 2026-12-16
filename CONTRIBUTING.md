# Contributing

Thanks for helping. This project gives AI agents access to a real person's WhatsApp, so changes are reviewed with safety first. Forks and pull requests from outside contributors are welcome.

By participating you agree to the [Code of Conduct](CODE_OF_CONDUCT.md). By contributing you agree that your work is released under the [MIT license](LICENSE).

## Before you start

- Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).
- For anything beyond a small fix, open an issue first so we can agree on the approach.
- Security problems go through [SECURITY.md](SECURITY.md), never through public issues.
- If your change can alter what an agent is allowed to do (policy, approvals, the human gate, media handling, anything that sends or deletes), read [docs/SECURITY-MODEL.md](docs/SECURITY-MODEL.md) first and say in the pull request which guarantee you preserved. Such changes get a closer review.

## Setup

Requirements: Node.js >= 24 (`.nvmrc` pins 24) and pnpm (pinned in `packageManager`; with Corepack run `corepack enable`).

```bash
git clone https://github.com/<you>/wa-agent-assistant.git   # your fork
cd wa-agent-assistant
pnpm install            # installs every package and the git hooks (the `prepare` script)
pnpm build              # builds the assistant
```

The default installation for someone who only wants to run the assistant is narrower (`pnpm install --frozen-lockfile --filter "wa-agent-assistant..."`, see the README); contributors install everything.

Use a throwaway state directory while developing so you never touch a real WhatsApp session:

```bash
export WA_AGENT_HOME=$(mktemp -d /tmp/wa.XXXX)
pnpm dev status
```

Tests never touch real WhatsApp or your real home directory. Keep it that way.

## Repository layout

One repository, three packages in a pnpm workspace:

| Package                    | Where                                | What it is                                                                                       |
| -------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------ |
| `wa-agent-assistant`       | the root (`src/`, `tests/`, `docs/`) | the daemon, the `wa` CLI and the `wa-mcp` MCP server                                             |
| `wa-agent-assistant-panel` | `packages/panel`                     | the optional subjects panel: its own server, web interface and MongoDB; command `wa-panel`       |
| `@wa-agent/contracts`      | `packages/contracts`                 | schemas and types the assistant and the panel share; internal, not published; imports only `zod` |

- One pull request can change both sides. When a shared format changes (a subject, an event, a tool input, a daemon call), change `packages/contracts` and the assistant and the panel in the same commit, so the compiler points at any side that did not follow.
- The assistant never imports the panel. The panel never imports `src/` of the assistant: it imports `@wa-agent/contracts` and talks to the daemon only through its socket. `tests/architecture/packages.test.ts` enforces both, and also that the contract imports only `zod`.
- Lint, formatting, commit messages and the git hooks are configured once, at the root, and cover every package.
- Panel commands run from anywhere with `pnpm --filter wa-agent-assistant-panel <script>`, for example `pnpm --filter wa-agent-assistant-panel run check` (types, cycles and tests; its tests start a MongoDB container, so Docker must be running) and `pnpm --filter wa-agent-assistant-panel run build`.

## Scripts

| Script               | What it does                                                                   |
| -------------------- | ------------------------------------------------------------------------------ |
| `pnpm check`         | lint, typecheck, cycles and the tests of every package: the same gates CI runs |
| `pnpm lint`          | Biome lint, format and import order check                                      |
| `pnpm format`        | Biome with safe fixes applied                                                  |
| `pnpm typecheck`     | `tsc --noEmit` over `src` and `tests`, then in each package                    |
| `pnpm cycles`        | circular-import check with madge, then in each package                         |
| `pnpm test`          | the assistant unit and integration suite (vitest)                              |
| `pnpm test:packages` | the suites of `packages/*` (the panel one needs Docker)                        |
| `pnpm test:coverage` | the suite with v8 coverage and the minimum thresholds                          |
| `pnpm build`         | clean build into `dist/`                                                       |
| `pnpm pack:check`    | build, then `npm pack --dry-run` to list what would be published               |

## Branches

- `main` is stable: every commit on it is releasable. Releases are tags (`vX.Y.Z`) on `main`.
- `develop` is the integration branch: finished work lands here first and is promoted to `main`.
- Create feature branches from `develop` (in your fork, or in the repository if you have write access) and open the pull request against `develop`.
- Both `main` and `develop` are protected: changes arrive through pull requests with passing checks and a review. Pull requests are squash-merged, so the **pull request title** becomes the commit message and must follow Conventional Commits.

## Commits

[Conventional Commits](https://www.conventionalcommits.org), in English, header up to 100 characters, lowercase subject:

```text
feat(mcp): add audit filters to wa_list_audit
fix(driver): stop reconnecting when the connection is replaced
docs(security): clarify the draft confirmation gate
test(policy): cover the allowlist with a 9th-digit number
refactor(store): extract the message cursor query
chore(deps): bump vitest
```

Allowed types: `build`, `chore`, `ci`, `docs`, `feat`, `fix`, `perf`, `refactor`, `revert`, `style`, `test`. Use the body to explain **why**. Commit messages, pull request titles and pull request descriptions must not carry a tool signature ("Generated with ...", a robot emoji) or a `Co-Authored-By` trailer. The commitlint rule `no-tool-signature` (in `commitlint.config.js`) enforces this on every commit message in the `commit-msg` hook and on the pull request title and commits in CI; the rule for descriptions is checked in review. Mark breaking changes with `!` (`feat(policy)!: ...`) and a `BREAKING CHANGE:` footer.

## Git hooks

[lefthook](https://lefthook.dev) installs these hooks when you run `pnpm install` (reinstall with `pnpm exec lefthook install`):

- `pre-commit`: Biome on the staged files, and `pnpm typecheck`.
- `commit-msg`: commitlint checks the message against Conventional Commits.
- `pre-push`: the full test suite.

CI runs the same checks, so skipping hooks with `--no-verify` only moves the failure to your pull request.

## Tests and coverage

- Every behavior change comes with tests; a bug fix comes with a test that fails without the fix.
- Follow the style of the existing tests: Given-When-Then names, fakes and temporary directories, no real network, no real WhatsApp, no real home directory.
- Run a single file with `pnpm vitest run tests/<path>`.
- Coverage: `pnpm test:coverage` prints a summary and writes `coverage/lcov.info` and `coverage/coverage-summary.json`. The thresholds in `vitest.config.ts` are floors, not goals: raise them when you add tests, never lower them to make a build pass.
- No message text, credentials or full phone numbers in logs, fixtures or docs. Use obviously fictional values (`+55 11 90000-0000`, `user@example.com`).

## Architecture boundaries

Layers import each other only through `src/core` interfaces, and `tests/architecture/boundaries.test.ts` enforces it. A new cross-module import needs a written reason. Between packages the rule is stricter (see [Repository layout](#repository-layout)): `tests/architecture/packages.test.ts` fails on an import of the panel from the assistant, of the assistant from the panel, or of anything but `zod` from the contract, and on a new folder under `packages/` that has no rule. Details and the layer list are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Pull requests

1. Fork, branch from `develop`, make the change, add tests.
2. Run `pnpm check` and `pnpm build`.
3. Open a pull request against `develop` and fill in the template. Describe what changed, why, and how you tested it.
4. First-time contributors' workflows need a maintainer to approve the run before CI starts. This is expected.
5. Address review comments with new commits; maintainers squash on merge.

The pull request template carries the checklist: tests, docs, Conventional Commit title, no secrets or personal data, write capabilities respecting the policy and audited, layer boundaries respected.

## Use of this project

Do not use this project for spam, harassment or unsolicited messaging, and do not submit changes whose purpose is to evade WhatsApp's or users' protections.
