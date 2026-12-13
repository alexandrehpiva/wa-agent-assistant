# @wa-agent/contracts

The formats the WhatsApp assistant and its subjects panel exchange, written once as zod schemas and types. The
package is internal to this repository and is not published.

- `src/panel/domain.ts`: subjects, events, folders (`group`), the history of changes, views, outgoing messages,
  limits and enumerations (strict records). `SUBJECT_DEFAULTS` and `EVENT_DEFAULTS` are what a document stored before
  the organization fields reads as.
- `src/panel/errors.ts`: error codes, the rule codes of `rule_violation`, the step names, and the `details` of each code.
- `src/panel/tools.ts`: the inputs of the tools of the assistant for the panel, the batch (steps, preview, answer),
  undo, proposals, the answers of the writes, and `PANEL_TOOLS`, the one table of tool, RPC, MCP and route names.
- `src/panel/api.ts`: request bodies and query strings the panel validates, responses it serves, the bus notices, and
  the tolerant schemas the assistant uses to read them (unknown fields are dropped, so a newer panel does not break an
  older assistant).
- `src/settings/settings.ts`: the registry of the settings the owner can adjust (default, range, unit, when it
  applies, owner, direction rule as data). `src/settings/rpc.ts`: the assistant RPC for the configuration, plan usage
  and turn statistics, and the panel routes of the Settings area and the duty measurement.
- `src/daemon/wire.ts`: the daemon answers the panel reads, and the machine codes for refused requests.
- `src/version.ts`: `CONTRACT_VERSION`, equal to the version of the repository (a test checks it).

Rules: it depends only on `zod`, imports nothing from `node:`, does no I/O and holds no text for people (each
application keeps its own sentences). A format change is one commit that also fixes the side that did not follow.

`tests/snapshots/schemas.json` is the JSON Schema of every exported schema. A diff there is a contract change; to
accept it on purpose run `UPDATE_CONTRACT_SNAPSHOT=1 pnpm --filter @wa-agent/contracts test` and `pnpm format`.

How the package is resolved is described in `docs/adr/0004-monorepo-panel-and-contracts.md` (Implementation notes).
