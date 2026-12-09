#!/usr/bin/env bash
# Configures a GitHub repository for this project: branch protection for `main` and `develop`,
# merge settings, fork pull request handling, and the repository security features.
# Every call is documented in docs/BRANCH-PROTECTION.md. Safe to run again: each call sets a state.
#
# Usage:
#   scripts/configure-github.sh [OWNER/REPO] [--dry-run] [--enforce-admins] [--require-code-owners]
#
# Needs the GitHub CLI (`gh`), authenticated as a repository admin. With --dry-run it only prints
# the calls and never runs `gh` (no network, no authentication needed).
set -euo pipefail

DRY_RUN=0
ENFORCE_ADMINS=false
CODE_OWNERS=false
REPO=""
PROTECTED_BRANCHES=(main develop)
# Names of the CI jobs in .github/workflows/ci.yml and codeql.yml. Keep in sync with them.
REQUIRED_CHECKS=(
  "Lint"
  "Typecheck"
  "Cycles"
  "Test (Node 24)"
  "Build and pack"
  "Secret scan (gitleaks)"
  "Dependency audit"
  "Commit messages"
  "Analyze (javascript-typescript)"
)
FAILED=0

usage() {
  sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'
}

for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --enforce-admins) ENFORCE_ADMINS=true ;;
    --require-code-owners) CODE_OWNERS=true ;;
    -h | --help)
      usage
      exit 0
      ;;
    -*)
      echo "Unknown option: $arg" >&2
      usage >&2
      exit 2
      ;;
    *)
      if [ -n "$REPO" ]; then
        echo "Only one OWNER/REPO argument is accepted." >&2
        exit 2
      fi
      REPO="$arg"
      ;;
  esac
done

if [ -z "$REPO" ]; then
  if [ "$DRY_RUN" -eq 1 ]; then
    REPO="alexandrehpiva/wa-agent-assistant"
    echo "# dry run without a repository argument: using the placeholder $REPO"
  else
    REPO="$(gh repo view --json nameWithOwner --jq .nameWithOwner)"
  fi
fi

case "$REPO" in
  */*) ;;
  *)
    echo "Repository must be OWNER/REPO, got: $REPO" >&2
    exit 2
    ;;
esac

# Runs `gh api`, or prints it in dry-run. Arguments: LABEL OPTIONAL(0|1) METHOD PATH [JSON_BODY]
call() {
  local label="$1" optional="$2" method="$3" path="$4" body="${5:-}"
  echo "# $label"
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "gh api --method $method $path${body:+ --input -}"
    [ -n "$body" ] && printf '%s\n' "$body"
    echo
    return 0
  fi
  local status=0
  if [ -n "$body" ]; then
    printf '%s' "$body" | gh api --method "$method" "$path" --input - >/dev/null || status=$?
  else
    gh api --method "$method" "$path" >/dev/null || status=$?
  fi
  if [ "$status" -ne 0 ]; then
    if [ "$optional" -eq 1 ]; then
      echo "  warning: not applied (the feature may be unavailable for this plan or visibility); set it in the web UI" >&2
    else
      echo "  error: call failed" >&2
      FAILED=1
    fi
  fi
}

checks_json() {
  local out="" c
  for c in "${REQUIRED_CHECKS[@]}"; do
    out="${out:+$out, }\"$c\""
  done
  printf '[%s]' "$out"
}

branch_exists() {
  gh api "repos/$REPO/git/ref/heads/$1" >/dev/null 2>&1
}

echo "Repository: $REPO"
[ "$DRY_RUN" -eq 1 ] && echo "Mode: dry run (nothing is sent to GitHub)"
echo

# 1. Merge settings: squash only (linear history), PR title as commit title, branches deleted after merge.
call "Merge settings: squash only, delete head branches after merge, offer 'update branch'" 0 PATCH "repos/$REPO" '{
  "allow_squash_merge": true,
  "allow_merge_commit": false,
  "allow_rebase_merge": false,
  "allow_auto_merge": true,
  "allow_update_branch": true,
  "delete_branch_on_merge": true,
  "squash_merge_commit_title": "PR_TITLE",
  "squash_merge_commit_message": "PR_BODY"
}'

# 2. Security features.
call "Secret scanning and push protection" 1 PATCH "repos/$REPO" '{
  "security_and_analysis": {
    "secret_scanning": { "status": "enabled" },
    "secret_scanning_push_protection": { "status": "enabled" }
  }
}'
call "Dependabot alerts (vulnerability alerts)" 1 PUT "repos/$REPO/vulnerability-alerts"
call "Dependabot security updates" 1 PUT "repos/$REPO/automated-security-fixes"
call "Private vulnerability reporting" 1 PUT "repos/$REPO/private-vulnerability-reporting"

# 3. Actions for pull requests from forks: workflows of first-time contributors wait for approval,
#    and the default token is read-only and cannot approve pull requests.
call "Fork pull requests: require approval for first-time contributors" 1 PUT \
  "repos/$REPO/actions/permissions/fork-pr-contributor-approval" '{"approval_policy": "first_time_contributors"}'
call "Workflow token: read-only by default, cannot approve pull requests" 1 PUT \
  "repos/$REPO/actions/permissions/workflow" '{"default_workflow_permissions": "read", "can_approve_pull_request_reviews": false}'

# 4. The `develop` branch must exist before it can be protected: create it from the tip of `main` if missing.
if [ "$DRY_RUN" -eq 1 ]; then
  echo "# Create 'develop' from the tip of 'main' when it does not exist (checked with gh api repos/$REPO/git/ref/heads/develop)"
  echo "gh api --method POST repos/$REPO/git/refs --input -"
  echo '{"ref": "refs/heads/develop", "sha": "<sha of the tip of main>"}'
  echo
else
  if branch_exists develop; then
    echo "# Branch 'develop' already exists"
    echo
  else
    echo "# Creating 'develop' from the tip of 'main'"
    main_sha="$(gh api "repos/$REPO/git/ref/heads/main" --jq .object.sha)"
    gh api --method POST "repos/$REPO/git/refs" -f ref="refs/heads/develop" -f sha="$main_sha" >/dev/null
    echo
  fi
fi

# 5. Branch protection for main and develop.
CHECKS="$(checks_json)"
for branch in "${PROTECTED_BRANCHES[@]}"; do
  call "Protect '$branch': PR with 1 approval, stale reviews dismissed, required checks up to date, linear history, no force-push, no deletion" 0 PUT \
    "repos/$REPO/branches/$branch/protection" "{
  \"required_status_checks\": { \"strict\": true, \"contexts\": $CHECKS },
  \"enforce_admins\": $ENFORCE_ADMINS,
  \"required_pull_request_reviews\": {
    \"dismiss_stale_reviews\": true,
    \"require_code_owner_reviews\": $CODE_OWNERS,
    \"required_approving_review_count\": 1,
    \"require_last_push_approval\": false
  },
  \"restrictions\": null,
  \"required_linear_history\": true,
  \"allow_force_pushes\": false,
  \"allow_deletions\": false,
  \"required_conversation_resolution\": true
}"
done

if [ "$FAILED" -ne 0 ]; then
  echo "Some required calls failed. Check that you are an admin of $REPO and that the branches exist." >&2
  exit 1
fi
echo "Done."
