# Repository settings and branch protection

`scripts/configure-github.sh` applies the repository settings this project expects: protected `main` and `develop`, squash-only merges, safe handling of pull requests from forks, and the GitHub security features. This page documents every call it makes, why, how to undo it, and how to do the same in the web UI.

## Running it

You need the [GitHub CLI](https://cli.github.com) signed in as an **admin** of the repository.

```bash
scripts/configure-github.sh --dry-run OWNER/REPO   # print every call, send nothing, needs no network or login
scripts/configure-github.sh OWNER/REPO             # apply
scripts/configure-github.sh                        # apply to the repository of the current directory (gh repo view)
```

| Option                  | Effect                                                                                                                                     |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `--dry-run`             | Prints the `gh api` calls and request bodies. Never runs `gh`.                                                                             |
| `--enforce-admins`      | Also applies the branch rules to repository admins (off by default, see [Admins](#admins-and-solo-maintainers)).                           |
| `--require-code-owners` | Requires a review from the people in `.github/CODEOWNERS`. Enable it only once the owners in that file match the people who should review. |

The script is idempotent: every call sets a state, so running it twice changes nothing the second time. Features that the account or plan cannot enable (for example secret scanning on a private repository without the paid add-on) print a warning and the script continues; the branch protection and merge settings are required and make the script exit non-zero when they fail.

Run order: the `develop` branch is created first (from the tip of `main`) because a branch must exist to be protected. Push the first commit to `main` before running the script.

## Required status checks

The checks come from the CI workflows and are matched by **job name**. Keep `REQUIRED_CHECKS` in the script in sync with them.

| Check                    | Workflow | What it proves                                                                                          |
| ------------------------ | -------- | ------------------------------------------------------------------------------------------------------- |
| `Lint`                   | `ci.yml` | Biome lint, format and import order                                                                     |
| `Typecheck`              | `ci.yml` | `tsc --noEmit` is clean                                                                                 |
| `Cycles`                 | `ci.yml` | No circular imports (madge)                                                                             |
| `Test (Node 24)`         | `ci.yml` | The suite passes with coverage above the thresholds                                                     |
| `Build and pack`         | `ci.yml` | The build works and the npm tarball has its entrypoints                                                 |
| `Panel`                  | `ci.yml` | The panel package passes its type check, import cycles and tests (with a MongoDB container), and builds |
| `Secret scan (gitleaks)` | `ci.yml` | No secrets in the full history or the tree                                                              |
| `Dependency audit`       | `ci.yml` | `pnpm audit --prod` finds no known vulnerable dependency                                                |
| `Commit messages`        | `ci.yml` | PR title and commits follow Conventional Commits (skipped for Dependabot)                               |

`Test (Node 25)` and `Test (macOS)` run too but are **not** required: Node 25 is an early signal for the next release, and the macOS job runs the whole suite, including the tests that need launchd, osascript and `say`, on a runner whose availability must not block a merge. All required jobs run on `ubuntu-latest`. CodeQL (`codeql.yml`) also reports, but is not required either.

A required check that has never run on the repository cannot be selected in the web UI; the API accepts the names regardless, so run the script after the workflows exist or push once to let them report.

## What each call does

Every call below is a `gh api` request; `<repo>` is `OWNER/REPO`.

### 1. Merge settings

```bash
gh api --method PATCH repos/<repo> --input - <<'JSON'
{ "allow_squash_merge": true, "allow_merge_commit": false, "allow_rebase_merge": false,
  "allow_auto_merge": true, "allow_update_branch": true, "delete_branch_on_merge": true,
  "squash_merge_commit_title": "PR_TITLE", "squash_merge_commit_message": "PR_BODY" }
JSON
```

- **Squash only.** One pull request is one commit on the branch. This keeps history linear and makes the **pull request title** the commit message, which CI checks against Conventional Commits.
- **Delete branch on merge** removes merged head branches automatically. **Update branch** adds the button that brings a pull request up to date with its base.
- **Auto-merge** lets a maintainer queue a pull request to merge when the required checks pass.
- Undo: send the same call with the values you want (for example `"allow_merge_commit": true`).
- UI: Settings, General, Pull Requests.

### 2. Security features

```bash
gh api --method PATCH repos/<repo> --input - <<'JSON'
{ "security_and_analysis": { "secret_scanning": { "status": "enabled" },
                             "secret_scanning_push_protection": { "status": "enabled" } } }
JSON
gh api --method PUT repos/<repo>/vulnerability-alerts
gh api --method PUT repos/<repo>/automated-security-fixes
gh api --method PUT repos/<repo>/private-vulnerability-reporting
```

- **Secret scanning and push protection** flag known secret formats and reject a push that contains one. This complements the gitleaks job in CI.
- **Vulnerability alerts** and **security updates** make Dependabot report and fix known-vulnerable dependencies (version updates are configured in `.github/dependabot.yml`).
- **Private vulnerability reporting** is the channel promised in `SECURITY.md`.
- Undo: `PATCH` the same fields with `"disabled"`, and `DELETE` the three `PUT` endpoints.
- UI: Settings, Advanced Security (or Code security).

### 3. Pull requests from forks

```bash
gh api --method PUT repos/<repo>/actions/permissions/fork-pr-contributor-approval \
  -f approval_policy=first_time_contributors
gh api --method PUT repos/<repo>/actions/permissions/workflow \
  -f default_workflow_permissions=read -F can_approve_pull_request_reviews=false
```

- Forks are welcome. CI runs on the `pull_request` event, so code from a fork runs with a read-only token and **no secrets**. The workflows never use `pull_request_target`.
- A first-time contributor's workflows wait for a maintainer to click **Approve and run**, so a drive-by pull request cannot burn CI minutes or probe the runners.
- The default workflow token is read-only and cannot approve pull requests; each workflow raises permissions only for the job that needs it (`release.yml` publishes with `contents: write` in one job).
- Undo: use `approval_policy=all_external_contributors` for stricter or `first_time_contributors_new_to_github` for looser approval; set `default_workflow_permissions=write` to widen the token.
- UI: Settings, Actions, General.

### 4. The `develop` branch

If `develop` does not exist, the script creates it from the tip of `main`:

```bash
gh api repos/<repo>/git/ref/heads/main --jq .object.sha
gh api --method POST repos/<repo>/git/refs -f ref=refs/heads/develop -f sha=<sha of main>
```

`develop` is the integration branch (see `CONTRIBUTING.md`). An existing branch is left untouched. Undo: `gh api --method DELETE repos/<repo>/git/refs/heads/develop` after removing its protection.

### 5. Protection of `main` and `develop`

Applied to each branch:

```bash
gh api --method PUT repos/<repo>/branches/<branch>/protection --input - <<'JSON'
{
  "required_status_checks": { "strict": true, "contexts": ["Lint", "Typecheck", "..."] },
  "enforce_admins": false,
  "required_pull_request_reviews": { "dismiss_stale_reviews": true, "require_code_owner_reviews": false,
                                     "required_approving_review_count": 1, "require_last_push_approval": false },
  "restrictions": null,
  "required_linear_history": true,
  "allow_force_pushes": false,
  "allow_deletions": false,
  "required_conversation_resolution": true
}
JSON
```

| Setting                                       | Value                                   | Why                                                                                                                                      |
| --------------------------------------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Require a pull request, 1 approval            | on                                      | Nothing reaches a long-lived branch without a second pair of eyes; important for a project that guards a real WhatsApp account.          |
| Dismiss stale approvals                       | on                                      | A new push invalidates earlier approvals, so approved code is the code that merges.                                                      |
| Required status checks, up to date (`strict`) | on                                      | The merge result was tested, not just the branch before someone else's change landed.                                                    |
| Linear history                                | on                                      | Pairs with squash-only merges: no merge commits, a readable `git log`, easy reverts.                                                     |
| Force pushes                                  | off                                     | History of a protected branch cannot be rewritten.                                                                                       |
| Deletions                                     | off                                     | A protected branch cannot be deleted by accident.                                                                                        |
| Conversation resolution                       | on                                      | Open review threads must be resolved before merge.                                                                                       |
| Code owner review                             | off (`--require-code-owners` to enable) | `.github/CODEOWNERS` lists the maintainer; in a fork the listed owner may not exist, and requiring their review would block every merge. |
| Restrictions on who can push                  | none                                    | Pull requests are the gate; the rules above apply to everyone with write access.                                                         |

- Undo: `gh api --method DELETE repos/<repo>/branches/<branch>/protection`.
- UI: Settings, Branches, Add branch ruleset (or classic branch protection rule) for `main` and `develop`, with the same options.

## Admins and solo maintainers

By default `enforce_admins` is `false`: repository admins can merge without the approval or bypass a failing check. That avoids deadlock when a single maintainer owns the repository (nobody else can approve their pull requests). Once there are at least two maintainers, run the script with `--enforce-admins` so the rules apply to everyone.

## Manual fallback (web UI)

If you cannot run the script, apply the same settings by hand:

1. Settings, General, Pull Requests: allow only squash merging, default message "Pull request title and description", tick "Automatically delete head branches" and "Always suggest updating pull request branches".
2. Settings, Advanced Security: enable Dependabot alerts, Dependabot security updates, private vulnerability reporting, secret scanning and push protection.
3. Settings, Actions, General: "Fork pull request workflows from outside collaborators" set to "Require approval for first-time contributors"; workflow permissions "Read repository contents and packages permissions", leave "Allow GitHub Actions to create and approve pull requests" off.
4. Settings, Branches: create `develop` from `main` if needed, then protect `main` and `develop` with the options in the table above and the required checks listed in [Required status checks](#required-status-checks).
