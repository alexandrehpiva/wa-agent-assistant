# @wa-agent/contracts

The formats the WhatsApp assistant and its subjects panel exchange, written once as zod schemas and types. The
package is internal to this repository and is not published.

- `src/panel/domain.ts`: subjects, events, views, outgoing messages, limits and enumerations (strict records).
- `src/panel/api.ts`: request bodies the panel validates, responses it serves, and the tolerant schemas the
  assistant uses to read them (unknown fields are dropped, so a newer panel does not break an older assistant).
- `src/daemon/wire.ts`: the daemon answers the panel reads, and the machine codes for refused requests.
- `src/version.ts`: `CONTRACT_VERSION`, equal to the version of the repository (a test checks it).

Rules: it depends only on `zod`, imports nothing from `node:`, does no I/O and holds no text for people (each
application keeps its own sentences). A format change is one commit that also fixes the side that did not follow.

`tests/snapshots/schemas.json` is the JSON Schema of every exported schema. A diff there is a contract change; to
accept it on purpose run `UPDATE_CONTRACT_SNAPSHOT=1 pnpm --filter @wa-agent/contracts test` and `pnpm format`.

How the package is resolved is described in `docs/adr/0004-monorepo-panel-and-contracts.md` (Implementation notes).
