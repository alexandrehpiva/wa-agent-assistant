## What and why

<!-- What changed, and the reason. Link the issue: "Closes #123". -->

## How it was tested

<!-- Commands run, new tests, manual steps. -->

## Checklist

- [ ] The pull request title follows [Conventional Commits](https://www.conventionalcommits.org) (it becomes the squash commit), for example `fix(driver): stop reconnecting on connection replaced`
- [ ] Tests added or updated, and `pnpm check` passes locally
- [ ] Coverage did not drop (`pnpm test:coverage`)
- [ ] Documentation updated if behavior, configuration or tools changed
- [ ] No secrets, message text, phone numbers or personal data in code, fixtures, logs or this description
- [ ] Write capabilities respect the policy (mode, allowlist, rate limits, dry run) and are audited
- [ ] Layer boundaries respected (see `docs/ARCHITECTURE.md`)
