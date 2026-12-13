# 0001. Separate repository, plugged into the assistant through its public seams

Date: 2026-12-11. Status: accepted.

Note: the panel now lives in `packages/panel` of the wa-agent-assistant repository; see ADR 0004 of that repository. The rest of this record is kept as written.

## Context

The owner wants a subjects panel for the traffic of his WhatsApp assistant and asked whether it should live in the assistant repository or in its own repository that plugs into the assistant, preferring to avoid a monolith. The assistant (`wa-agent-assistant`) is already large: a daemon that owns the WhatsApp session, a layered module system enforced by an import-boundary test, an encrypted SQLite store, a human approval gate and a release process. The panel brings things the assistant does not have and should not carry: a web server, a browser UI, a document database in Docker.

What the assistant already offers to other local programs: HTTP RPC over its unix socket (`POST /rpc/<method>`, actor header), the `wa` CLI with `--json`, `wa notify`, and MCP. Its integration guide says other programs must ask the daemon and never touch its state directory.

## Decision

The panel is a separate repository, `wa-agent-assistant-panel` (binary `wa-panel`), that talks to the assistant only through the daemon socket. It reads the self chat with `waitForMessages`, `listMessages` and `getMessageContext`, reads the assistant's working-memory topics as hints, and sends owner requests with `agentSimulate`.

The reverse direction (the assistant's model writing to the panel) is a small adapter module inside the assistant (`src/panel/`), which calls the panel's local HTTP API with an agent token and fails closed when the panel is not installed. It is the only code the panel needs inside the assistant, and it goes through the assistant's normal review and release.

## Consequences

- The assistant does not gain a web server, React, MongoDB or Docker dependencies; its release cadence is independent of the panel's.
- The panel depends on the daemon's RPC contract (method names and shapes). The `DaemonPort` in this repository isolates it; contract changes in the assistant need a matching change here.
- The panel acts as the owner (`x-wa-actor: cli`), like the CLI. It must therefore authenticate its own users strictly (ADR 0004).
- Two repositories to keep in step: the adapter module and this API. The API is versioned under `/api` and the adapter checks `GET /api/health` before use.
