# ADR 0002: Account usage comes from the account manager

Status: accepted.

## Context

The assistant runs `claude` on a queue of accounts (`assistant.backends`). The account manager (`cca`) measures plan usage and hot-swaps the `~/.claude` slot between accounts. Before this decision the assistant learned limits only from errors and stored a block per folder, and it also spread a block to every folder that held the same real account.

An incident showed the flaw. The slot held account P, which hit its 5-hour limit, and the block was recorded on the slot folder. The manager then swapped the slot to account M. The block was now read as M's, and it spread to M's own folder. The limiter saw every account blocked until P's reset and refused every request while M had room. A refused request was not kept anywhere, although the notice promised the assistant would come back on its own.

## Options considered

1. Keep a usage algorithm in the assistant (probe `/usage` per account, estimate, pick). A second copy of logic the manager already maintains, and it drifts when the manager changes.
2. Delegate to the manager and let the assistant swap the slot when an account is blocked. The slot is shared with the owner's interactive sessions; a swap from here can pull the credential from under them, and it competes with the manager's own monitor.
3. Delegate measurement to the manager, keep routing in the assistant, never swap. The assistant reads `cca status --json` (version 1, local, no tokens) and keeps its own folders as the places to run.

## Decision

Option 3.

- A block carries the real account that hit it (`block_identity`) and applies only to that account. A block with no identity applies to its own folder only. A swap during a run drops the identity.
- The queue also counts what the manager measures: an account measured as blocked is skipped until its reset; an account measured as free after a block was recorded is tried again. Advice older than five minutes, or from a manager that is missing or unreadable, is ignored and the queue behaves as before.
- While every account is out, the owner's request is parked (`skipped_stale`, reason `usage_wait`), the owner is told the truth, and one timer resumes it at the earliest return. While something waits, the manager is asked every two minutes, so a swap or a measured reset wakes the wait early. Parked rows survive a restart.
- The assistant never writes to the manager and never swaps the slot.

## Consequences

- The interface with the manager is `cca status --json`, version 1: `slot.activeAccountId` and, per account, `configDir` and `usage.{measured, measuredAt, blocked, blockedUntil, headroomPercent}`. A change of that shape needs a new version number.
- The last-resort role for a gateway backend (`docs/GROK-FALLBACK.md`) rides on the same queue: it answers only while every other entry is out.
