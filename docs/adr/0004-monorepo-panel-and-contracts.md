# ADR 0004: One repository, with the panel and the contracts as packages

Status: Accepted.

## Context

The assistant (this repository, a daemon that owns the WhatsApp session) has an optional companion, the subjects panel: a web server, a React interface and a MongoDB, kept in its own repository and plugged in through the daemon socket and a small adapter module (`src/panel/`). Panel v2 adds folders, a change history, a chat inside the panel and a settings area. Every one of those features changes a data format that both programs must know: subjects, events, tool inputs, chat events, file references, refusal codes.

Today the shared contract is written twice by hand (`src/panel/contract.ts` here, `src/contracts/` in the panel), and the file says it is "restated, not imported". Panel v2 would multiply the repeated part by four or five, and every change would need three steps (publish the contract, bump the assistant, bump the panel). Quality tooling (Biome, TypeScript, lefthook, commitlint, CI) is also configured once per repository.

Two things are separate questions and must not be mixed. Where the code runs: the assistant and the panel stay two programs, so a panel failure never takes WhatsApp down (panel ADR 0001). Where the code lives: this decision.

## Options considered

1. Two repositories plus a third one for the contract. Nothing moves, the panel can stay private. Every contract change is three versions in three repositories, the versions can drift, and the quality configuration exists three times.
2. A full monorepo with the assistant moved to `packages/assistant`. Symmetric folders. It rewrites every path of the assistant, changes the build and service paths of an installed daemon, and forces a rebase with path conflicts on every open branch.
3. A monorepo with the assistant kept at the root, and the panel and the contract as packages under `packages/`. One commit changes a contract and both sides; open branches conflict only in the workspace and lockfile files; the daemon install keeps its paths.

## Decision

Option 3.

```
package.json, src/, tests/, docs/   the assistant, where it is today (workspace root)
pnpm-workspace.yaml                 packages/*
packages/contracts/                 @wa-agent/contracts, internal, not published
packages/panel/                     the panel, command wa-panel
tests/architecture/packages.test.ts rule between packages
```

- Package rule, enforced by a test that reads real imports: the assistant never imports the panel; the panel imports only `@wa-agent/contracts`, never `src/` of the assistant, and talks to the daemon only through its socket; the contracts package imports only `zod`.
- The contracts package holds schemas and types: subjects, events, groups, changes, batches, tool inputs, panel API bodies, chat events and messages, file references, the daemon calls the panel uses, refusal and error codes, limits, and `CONTRACT_VERSION`. It holds no code that does something (no HTTP client, SSE server, database access, Markdown rendering, approval logic) and no text for people. It does no I/O and imports nothing from `node:`.
- `zod` is a dependency of each consumer, not bundled, so all three share one copy.
- The default installation of the assistant installs only the assistant and the contracts package. The panel stays optional, with its own install command.
- The panel is imported as a single commit of its current files, reviewed before the import. Its earlier history is not carried into this repository; its decisions are preserved in the panel ADRs that come with it.
- Everything that enters from the panel (code, documents, tests, configuration, the import commit message) must be free of personal data, customer or people names, machine names and hosts, local paths and secrets. Test data is fictional.
- CI gains a required check `Panel` (Linux only, with the MongoDB container the panel tests already start) that runs on every pull request. The lint, type, cycle, test and commit-message configuration of the root applies to all three packages.
- Contract version: the panel health answer reports `CONTRACT_VERSION`, and `wa status` warns when the running panel was started from another commit than the daemon (the case of restarting only one of the two services after an update).

## Consequences

- A format change is one commit; the compiler fails on the side that did not follow.
- A change that touches only the panel now goes through the repository's pull request flow and its required checks. If that makes small panel changes too slow (CI above fifteen minutes per small change, repeatedly), or the panel gets another owner or its own release rhythm, or content that cannot be made neutral is found, the panel is extracted back with `git subtree split`, keeping what was done after the import.
- The assistant package check (`pack:check`) must carry the contracts with it, either as an embedded workspace dependency or as compiled output; which of the two works with pnpm is decided when the workspace is created and recorded here.
- A service of the panel installed from the old repository path must be reinstalled pointing at `packages/panel`, on every machine where it runs.
- Panel v2 can add its parts to the contract phase by phase (folders and batches first, chat events and routes next, attachments last), each in the same branch as the code that uses it.

## Implementation notes

How `@wa-agent/contracts` is resolved, in development and in a built package.

- Development (tsx, Vitest, `tsc --noEmit`, the Vite dev server): the package resolves to its source, so nothing needs
  to be built first. The mapping is written once per consumer: `paths` in `tsconfig.json` (root, `packages/panel`,
  `packages/panel/web`), and `resolve.alias` in `vitest.config.ts` (root and each panel project) and in the panel
  `vite.config.ts`. tsx reads the same `paths`. The panel `tsconfig.json` sets `rootDir` to `packages/` because the
  contract source lies outside the panel folder.
- Build: `pnpm build` compiles the contracts first (`scripts/build.mjs`, same atomic swap as `dist/`), then the
  assistant. The build configs (`tsconfig.build.json`) clear `paths`, so `tsc` reads the compiled package through the
  workspace link in `node_modules`, whose `exports` point at `packages/contracts/dist`. The panel build runs the
  contracts build before its own. The panel `dist` resolves the package through its workspace link at run time. The Vite
  bundle of the web UI is built from the contract source, and `zod` does not end up in it (the UI imports types only).
- Package check (`pack:check` and the "Build and pack" job): both options were tried with `npm pack --dry-run --json
  --ignore-scripts`. `bundledDependencies` does not work with a pnpm workspace link: npm bundled the link target
  with its own `node_modules` (840 `zod` files under `packages/contracts/`) and no usable `node_modules/@wa-agent/contracts`.
  Copying the compiled contracts into the assistant `dist` works: the build writes
  `dist/node_modules/@wa-agent/contracts` (compiled files plus a trimmed manifest) in the same work folder, so it goes in
  with the atomic swap and `files: ["dist"]` ships it (1037 files instead of 1021). Because of that the root lists the
  contracts as a `devDependency` (`workspace:*`, only for the link in development): the tarball then carries no
  `workspace:` specifier that npm could not install. `zod` stays a regular dependency of the assistant and is the single
  copy the contract uses.
- Proof: the tarball made by `npm pack` was extracted into a temporary folder, its production dependencies were installed
  there with npm, and `node dist/cli/main.js --version` printed the version, with the panel module (which imports the
  contract) loading from the vendored copy.
